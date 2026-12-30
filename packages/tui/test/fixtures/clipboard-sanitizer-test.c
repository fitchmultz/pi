// Exercise the production clipboard and worker without loading a sanitizer into Node.
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <xcb/xcb.h>
#include <X11/Xauth.h>

#define CHECK(expr) do { \
    if (!(expr)) { \
        fprintf(stderr, "%s:%d: check failed: %s\n", __FILE__, __LINE__, #expr); \
        abort(); \
    } \
} while (false)

static void wait_at(pthread_barrier_t* barrier) {
    int status = pthread_barrier_wait(barrier);
    CHECK(status == 0 || status == PTHREAD_BARRIER_SERIAL_THREAD);
}

// Let the real handshake block until shutdown, then keep both late readers alive
// long enough to exercise the replacement limit before they reclaim their jobs.
static bool stalled, check_busy;
static pthread_barrier_t entered, release;
static xcb_connection_t* handshake(int fd, xcb_auth_info_t* auth) {
    xcb_connection_t* connection = xcb_connect_to_fd(fd, auth);
    if (stalled) wait_at(&release);
    return connection;
}

// Hold the first caller inside its wait while a second caller tries the gate.
// Model one spurious wakeup, then use the real deadline for every subsequent wait.
static int worker_wait(pthread_cond_t* condition, pthread_mutex_t* mutex, const struct timespec* deadline) {
    if (!check_busy) return pthread_cond_timedwait(condition, mutex, deadline);
    check_busy = false;
    CHECK(pthread_mutex_unlock(mutex) == 0);
    wait_at(&entered);
    wait_at(&entered);
    CHECK(pthread_mutex_lock(mutex) == 0);
    return 0;
}

static void checked_dispose_auth(Xauth* cookie) {
    for (size_t i = 0; i < cookie->data_length; i++) CHECK(cookie->data[i] == 0);
    XauDisposeAuth(cookie);
}

#define pthread_cond_timedwait worker_wait
#define xcb_connect_to_fd handshake
#define XauDisposeAuth checked_dispose_auth
#include "../../native/linux/src/linux-platform-x11.c"
#undef XauDisposeAuth
#undef xcb_connect_to_fd
#undef pthread_cond_timedwait

// The addon resolves these exported symbols through its normal dlsym path.
napi_status napi_create_function(napi_env, const char*, size_t, napi_callback, void*, napi_value*);
napi_status napi_set_named_property(napi_env, napi_value, const char*, napi_value);
napi_status napi_create_string_utf8(napi_env, const char*, size_t, napi_value*);
napi_status napi_create_buffer_copy(napi_env, size_t, const void*, void**, napi_value*);
napi_status napi_create_error(napi_env, napi_value, napi_value, napi_value*);
napi_status napi_get_undefined(napi_env, napi_value*);
napi_status napi_create_async_work(napi_env, napi_value, napi_value, napi_async_execute_callback,
    napi_async_complete_callback, void*, napi_async_work*);
napi_status napi_create_promise(napi_env, napi_deferred*, napi_value*);
napi_status napi_queue_async_work(napi_env, napi_async_work);
napi_status napi_resolve_deferred(napi_env, napi_deferred, napi_value);
napi_status napi_reject_deferred(napi_env, napi_deferred, napi_value);
napi_status napi_delete_async_work(napi_env, napi_async_work);
napi_status napi_throw_error(napi_env, const char*, const char*);

// Only the calling thread interacts with the fake JS values and deferred.
struct napi_value__ { napi_callback callback; };
struct napi_deferred__ { napi_value settled; };
struct napi_async_work__ {
    napi_async_execute_callback execute;
    napi_async_complete_callback complete;
    void* data;
    bool queued, deleted;
};
struct napi_env__ {
    napi_callback text, image;
    napi_status property_status;
    bool threw;
    struct napi_value__ function, name, promise, result, undefined, message, error;
    struct napi_deferred__ deferred;
    struct napi_async_work__ work;
};

napi_status napi_create_function(napi_env env, const char* name, size_t length, napi_callback callback,
    void* data, napi_value* result) {
    CHECK(name && length == NAPI_AUTO_LENGTH && !data);
    env->function.callback = callback;
    *result = &env->function;
    return napi_ok;
}

napi_status napi_set_named_property(napi_env env, napi_value object, const char* name, napi_value value) {
    CHECK(object && value == &env->function);
    if (env->property_status != napi_ok) return env->property_status;
    if (strcmp(name, "getText") == 0) env->text = value->callback;
    else {
        CHECK(strcmp(name, "getImage") == 0);
        env->image = value->callback;
    }
    return napi_ok;
}

napi_status napi_throw_error(napi_env env, const char* code, const char* message) {
    CHECK(!code && strcmp(message, "Could not export native function") == 0 && !env->threw);
    env->threw = true;
    return napi_ok;
}

napi_status napi_create_string_utf8(napi_env env, const char* text, size_t length, napi_value* result) {
    if (length == NAPI_AUTO_LENGTH) {
        if (strcmp(text, "pi.clipboard") == 0) *result = &env->name;
        else {
            CHECK(strcmp(text, "Could not read X11 clipboard") == 0);
            *result = &env->message;
        }
    } else {
        CHECK(length == 9 && memcmp(text, "clipboard", length) == 0);
        *result = &env->result;
    }
    return napi_ok;
}

napi_status napi_create_buffer_copy(napi_env env, size_t length, const void* bytes, void** copy, napi_value* result) {
    CHECK(!copy && length == 9 && memcmp(bytes, "clipboard", length) == 0);
    *result = &env->result;
    return napi_ok;
}

napi_status napi_create_error(napi_env env, napi_value code, napi_value message, napi_value* result) {
    CHECK(!code && message == &env->message);
    *result = &env->error;
    return napi_ok;
}

napi_status napi_get_undefined(napi_env env, napi_value* result) {
    *result = &env->undefined;
    return napi_ok;
}

napi_status napi_create_async_work(napi_env env, napi_value resource, napi_value name,
    napi_async_execute_callback execute, napi_async_complete_callback complete, void* data, napi_async_work* result) {
    CHECK(!resource && name == &env->name);
    env->work = (struct napi_async_work__){.execute = execute, .complete = complete, .data = data};
    *result = &env->work;
    return napi_ok;
}

napi_status napi_create_promise(napi_env env, napi_deferred* deferred, napi_value* promise) {
    *deferred = &env->deferred;
    *promise = &env->promise;
    return napi_ok;
}

napi_status napi_queue_async_work(napi_env env, napi_async_work work) {
    CHECK(work == &env->work && !work->queued);
    work->queued = true;
    return napi_ok;
}

napi_status napi_resolve_deferred(napi_env env, napi_deferred deferred, napi_value value) {
    CHECK(deferred == &env->deferred && !deferred->settled);
    CHECK(value == &env->result || value == &env->undefined);
    deferred->settled = value;
    return napi_ok;
}

napi_status napi_reject_deferred(napi_env env, napi_deferred deferred, napi_value value) {
    CHECK(deferred == &env->deferred && !deferred->settled && value == &env->error);
    deferred->settled = value;
    return napi_ok;
}

napi_status napi_delete_async_work(napi_env env, napi_async_work work) {
    CHECK(work == &env->work && work->queued && !work->deleted);
    work->deleted = true;
    return napi_ok;
}

static void* execute_work(void* data) {
    napi_async_work work = data;
    work->execute(nullptr, work->data);
    return nullptr;
}

static void unavailable(void) {
    clipboard_job job = {.operation = CLIPBOARD_TEXT};
    clipboard_execute(&job);
    CHECK(!job.error && !job.data && job.format == CLIPBOARD_UNAVAILABLE);
}

typedef enum { CONTENT, UNAVAILABLE, REJECTION } outcome;

static void test_addon(bool image, outcome expected) {
    struct napi_env__ env = {};
    struct napi_value__ exports = {};
    CHECK(napi_register_module_v1(&env, &exports) == &exports);
    CHECK(env.text && env.image);
    napi_callback get = image ? env.image : env.text;
    CHECK(get(&env, nullptr) == &env.promise && env.work.queued);
    if (expected == CONTENT) {
        check_busy = true;
        CHECK(pthread_barrier_init(&entered, nullptr, 2) == 0);
    }
    pthread_t thread;
    CHECK(pthread_create(&thread, nullptr, execute_work, &env.work) == 0);
    if (expected == CONTENT) {
        wait_at(&entered);
        unavailable();
        wait_at(&entered);
    }
    CHECK(pthread_join(thread, nullptr) == 0);
    if (expected == CONTENT) CHECK(pthread_barrier_destroy(&entered) == 0);
    env.work.complete(&env, napi_ok, env.work.data);
    CHECK(env.work.deleted);
    switch (expected) {
        case CONTENT: CHECK(env.deferred.settled == &env.result); break;
        case UNAVAILABLE: CHECK(env.deferred.settled == &env.undefined); break;
        case REJECTION: CHECK(env.deferred.settled == &env.error); break;
        default: CHECK(false);
    }
}

static void test_export_failure(void) {
    struct napi_env__ env = {.property_status = napi_generic_failure};
    struct napi_value__ exports = {};
    CHECK(!napi_register_module_v1(&env, &exports) && env.threw && !env.text && !env.image);
    env = (struct napi_env__){.property_status = napi_pending_exception};
    CHECK(!napi_register_module_v1(&env, &exports) && !env.threw && !env.text && !env.image);
}

static void* parallel_read(void* data) {
    clipboard_request* request = data;
    wait_at(&entered);
    read_clipboard(request);
    CHECK(request->socket >= 0 && close(request->socket) == 0);
    clipboard_job* job = &request->result;
    CHECK(!job->error && job->format == (job->operation == CLIPBOARD_IMAGE ? CLIPBOARD_BUFFER : CLIPBOARD_UTF8));
    CHECK(job->data && job->length == 9 && memcmp(job->data, "clipboard", job->length) == 0);
    free(job->data);
    return nullptr;
}

static void test_parallel_reads(bool image) {
    enum { readers = 4 };
    pthread_t threads[readers];
    clipboard_request requests[readers] = {};
    CHECK(pthread_barrier_init(&entered, nullptr, readers) == 0);
    for (size_t i = 0; i < readers; i++) {
        requests[i].result.operation = image ? CLIPBOARD_IMAGE : CLIPBOARD_TEXT;
        requests[i].socket = -1;
        atomic_init(&requests[i].abandoned, false);
        CHECK(pthread_create(&threads[i], nullptr, parallel_read, &requests[i]) == 0);
    }
    for (size_t i = 0; i < readers; i++) CHECK(pthread_join(threads[i], nullptr) == 0);
    CHECK(pthread_barrier_destroy(&entered) == 0);
}

static void test_stalled(const char* retry_display) {
    stalled = true;
    CHECK(pthread_barrier_init(&release, nullptr, 3) == 0);
    unavailable();
    unavailable();
    test_addon(false, UNAVAILABLE); // Two abandoned readers exhaust the replacement slot.
    CHECK(pthread_mutex_lock(&worker_mutex) == 0);
    CHECK(!worker_busy && abandoned_readers == 2);
    CHECK(pthread_mutex_unlock(&worker_mutex) == 0);
    wait_at(&release);
    // The production readers are detached. Wait for both to finish under their own lock.
    for (;;) {
        CHECK(pthread_mutex_lock(&worker_mutex) == 0);
        bool done = abandoned_readers == 0;
        CHECK(pthread_mutex_unlock(&worker_mutex) == 0);
        if (done) break;
        struct timespec delay = {.tv_nsec = 1000000};
        nanosleep(&delay, nullptr);
    }
    CHECK(pthread_barrier_destroy(&release) == 0);
    stalled = false;
    CHECK(setenv("DISPLAY", retry_display, 1) == 0);
    clipboard_job retry = {.operation = CLIPBOARD_TEXT};
    clipboard_execute(&retry);
    CHECK(!retry.error && !retry.data && retry.format == CLIPBOARD_EMPTY);
}

int main(int argc, char** argv) {
    CHECK(argc >= 2);
    test_export_failure();
    if (strcmp(argv[1], "stalled") == 0) {
        CHECK(argc == 3);
        test_stalled(argv[2]);
    } else if (strcmp(argv[1], "error") == 0) {
        CHECK(argc == 3);
        bool image = strcmp(argv[2], "image") == 0;
        CHECK(image || strcmp(argv[2], "text") == 0);
        test_addon(image, REJECTION);
    } else {
        bool image = strcmp(argv[1], "image") == 0;
        CHECK(image || strcmp(argv[1], "text") == 0);
        test_parallel_reads(image);
        test_addon(image, CONTENT);
    }
    CHECK(pthread_mutex_lock(&worker_mutex) == 0);
    CHECK(worker_ready && !worker_busy && !abandoned_readers);
    CHECK(pthread_mutex_unlock(&worker_mutex) == 0);
    CHECK(pthread_cond_destroy(&worker_changed) == 0);
    CHECK(pthread_mutex_destroy(&worker_mutex) == 0);
}
