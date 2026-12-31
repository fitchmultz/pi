/* Exact-path vnode watches on the calling Node environment's libuv loop. */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/event.h>
#include <sys/stat.h>
#include <unistd.h>

#include <node_api.h>
#include <uv.h>

typedef struct binding binding;
typedef struct queue queue;
typedef struct registration registration;

struct binding {
    napi_env env;
    uv_loop_t *loop;
    queue *active;
    size_t handles;
    napi_async_cleanup_hook_handle cleanup;
};

struct queue {
    binding *owner;
    uv_poll_t *poll;
    int fd;
    uint64_t cookie;
    size_t capacity;
    registration **by_fd;
    registration *head;
};

struct registration {
    queue *watch_queue;
    registration *previous;
    registration *next;
    int fd;
    uint64_t cookie;
    napi_ref callback;
    napi_ref close_function;
    napi_async_context context;
    bool dispatching;
};

enum {
    /* Attribute changes include access changes and some file truncations. */
    topology_notes = NOTE_DELETE | NOTE_RENAME | NOTE_REVOKE | NOTE_ATTRIB,
    file_change_notes = NOTE_WRITE | NOTE_EXTEND,
};

static void poll_ready(uv_poll_t *handle, int status, int events);

static napi_value api_failure(napi_env env, napi_status status) {
    if (status != napi_pending_exception) {
        (void)napi_throw_error(env, "ERR_DARWIN_WATCH", "Could not initialize Darwin path watch");
    }
    return NULL;
}

static napi_status system_error(napi_env env, int error, napi_value *result) {
    char name[64];
    char description[128];
    /* libuv does not name ESTALE. */
    const char *code = error == -ESTALE ? "ESTALE" : uv_err_name_r(error, name, sizeof(name));
    const char *message = error == -ESTALE ? "Stale file handle" : uv_strerror_r(error, description, sizeof(description));
    napi_value code_value;
    napi_value message_value;
    napi_value errno_value;
    napi_status status = napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &code_value);
    if (status == napi_ok) status = napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &message_value);
    if (status == napi_ok) status = napi_create_int32(env, error, &errno_value);
    if (status == napi_ok) status = napi_create_error(env, NULL, message_value, result);
    if (status == napi_ok) {
        /* Define both fields directly so an Error.prototype setter cannot re-enter dispatch. */
        const napi_property_descriptor properties[] = {
            {.utf8name = "code", .value = code_value, .attributes = napi_default_jsproperty},
            {.utf8name = "errno", .value = errno_value, .attributes = napi_default_jsproperty},
        };
        status = napi_define_properties(env, *result, sizeof(properties) / sizeof(properties[0]), properties);
    }
    return status;
}

static napi_value throw_system_error(napi_env env, int error) {
    napi_value value;
    const napi_status status = system_error(env, error, &value);
    if (status != napi_ok) return api_failure(env, status);
    (void)napi_throw(env, value);
    return NULL;
}

static void finish_cleanup(binding *state) {
    if (state->cleanup != NULL && state->handles == 0) {
        (void)napi_remove_async_cleanup_hook(state->cleanup);
        free(state);
    }
}

static void poll_closed(uv_handle_t *handle) {
    queue *current = uv_handle_get_data(handle);
    binding *state = current->owner;
    free(current->by_fd);
    free(current);
    free(handle);
    --state->handles;
    finish_cleanup(state);
}

static void stop_queue(queue *current) {
    if (current->fd == -1) return;
    if (current->owner->active == current) current->owner->active = NULL;
    /* uv_close invalidates pending libuv events synchronously, before this fd can be reused. */
    uv_close((uv_handle_t *)current->poll, poll_closed);
    (void)close(current->fd);
    current->fd = -1;
}

static int start_queue(binding *state) {
    queue *current = calloc(1, sizeof(*current));
    if (current == NULL) return UV_ENOMEM;
    /* Ask the running libuv for its handle size instead of embedding its private layout. */
    current->poll = malloc(uv_handle_size(UV_POLL));
    if (current->poll == NULL) {
        free(current);
        return UV_ENOMEM;
    }
    current->owner = state;
    current->fd = kqueue(); /* Darwin kqueue descriptors are close-on-exec. */
    int status = current->fd == -1
        ? uv_translate_sys_error(errno)
        : uv_poll_init(state->loop, current->poll, current->fd);
    if (status != 0) {
        if (current->fd != -1) (void)close(current->fd);
        free(current->poll);
        free(current);
        return status;
    }
    ++state->handles;
    uv_handle_set_data((uv_handle_t *)current->poll, current);
    status = uv_poll_start(current->poll, UV_READABLE, poll_ready);
    if (status != 0) {
        stop_queue(current);
        return status;
    }
    uv_unref((uv_handle_t *)current->poll);
    state->active = current;
    return 0;
}

static void destroy_context(napi_env env, registration *watch) {
    if (watch->context != NULL) {
        (void)napi_async_destroy(env, watch->context);
        watch->context = NULL;
    }
}

static void unwatch(registration *watch) {
    queue *current = watch->watch_queue;
    if (current == NULL) return;
    napi_env env = current->owner->env;
    if (watch->previous != NULL) watch->previous->next = watch->next;
    else current->head = watch->next;
    if (watch->next != NULL) watch->next->previous = watch->previous;
    current->by_fd[watch->fd] = NULL;
    watch->watch_queue = NULL;
    (void)close(watch->fd); /* Also deletes its EVFILT_VNODE knote. */
    if (current->head == NULL) stop_queue(current);
    if (!watch->dispatching) destroy_context(env, watch);
    (void)napi_delete_reference(env, watch->callback);
    (void)napi_delete_reference(env, watch->close_function);
}

static napi_value close_watch(napi_env env, napi_callback_info info) {
    void *data;
    const napi_status status = napi_get_cb_info(env, info, NULL, NULL, NULL, &data);
    if (status != napi_ok) return api_failure(env, status);
    unwatch(data);
    return NULL;
}

static void finalize_watch(napi_env env, void *data, void *hint) {
    (void)env;
    (void)hint;
    /* Live registrations root their close functions; the env hook unroots them before finalization. */
    free(data);
}

static void notify(registration *watch, bool identity, int error) {
    napi_env env = watch->watch_queue->owner->env;
    napi_handle_scope scope;
    if (napi_open_handle_scope(env, &scope) != napi_ok) {
        if (error != 0) unwatch(watch);
        return;
    }
    napi_value callback;
    napi_value resource;
    napi_value receiver;
    napi_value args[2];
    const bool ready = napi_get_reference_value(env, watch->callback, &callback) == napi_ok
        && napi_get_reference_value(env, watch->close_function, &resource) == napi_ok
        && napi_get_global(env, &receiver) == napi_ok
        && napi_get_boolean(env, identity, &args[0]) == napi_ok
        && (error == 0 || system_error(env, error, &args[1]) == napi_ok);
    if (ready) {
        /* The local resource keeps the registration alive across close, GC, and re-entry. */
        watch->dispatching = true;
        if (error != 0) unwatch(watch);
        const napi_status status = napi_make_callback(env, watch->context, receiver, callback,
            error == 0 ? 1U : 2U, args, NULL);
        if (watch->watch_queue == NULL) destroy_context(env, watch);
        watch->dispatching = false;
        if (status == napi_pending_exception) {
            bool pending;
            napi_value exception;
            if (napi_is_exception_pending(env, &pending) == napi_ok && pending
                && napi_get_and_clear_last_exception(env, &exception) == napi_ok) {
                (void)napi_fatal_exception(env, exception);
            }
        }
    } else if (error != 0) {
        unwatch(watch);
    }
    (void)napi_close_handle_scope(env, scope);
}

static void fail_queue(queue *current, int error) {
    /* Detach before calling JS so recovery can start a new queue immediately. */
    stop_queue(current);
    while (current->head != NULL) notify(current->head, false, error);
}

static void poll_ready(uv_poll_t *handle, int status, int events) {
    queue *current = uv_handle_get_data((uv_handle_t *)handle);
    if (status != 0) {
        fail_queue(current, status);
        return;
    }
    if (!(events & UV_READABLE)) return;

    /* A level-triggered poll will call again if there is more than one batch. */
    struct kevent64_s batch[64];
    const int count = kevent64(current->fd, NULL, 0, batch, 64, KEVENT_FLAG_IMMEDIATE, NULL);
    if (count == -1) {
        if (errno != EINTR) fail_queue(current, uv_translate_sys_error(errno));
        return;
    }
    for (int i = 0; i < count && current->fd != -1; ++i) {
        const struct kevent64_s *event = &batch[i];
        if (event->ident >= current->capacity) continue;
        registration *watch = current->by_fd[event->ident];
        /* An earlier callback can close an fd and open a different watch in its place. */
        if (watch == NULL || watch->cookie != event->udata) continue;
        if (event->flags & EV_ERROR) {
            const int error = event->data == 0 ? EIO : (int)event->data;
            notify(watch, false, uv_translate_sys_error(error));
        } else if (event->fflags & NOTE_REVOKE) {
            /* REVOKE also removes the kernel registration. Never leave a dead watch armed. */
            notify(watch, true, -ESTALE);
        } else if (event->fflags & (topology_notes | file_change_notes)) {
            notify(watch, (event->fflags & topology_notes) != 0, 0);
        }
    }
}

static void cleanup_binding(napi_async_cleanup_hook_handle hook, void *data) {
    binding *state = data;
    state->cleanup = hook;
    queue *current = state->active;
    if (current != NULL) {
        while (current->head != NULL) unwatch(current->head);
        stop_queue(current);
    }
    finish_cleanup(state);
}

static bool same_vnode(const struct stat *left, const struct stat *right) {
    return left->st_dev == right->st_dev && left->st_ino == right->st_ino;
}

static int open_watch_path(const char *path, struct stat *opened) {
    const int flags = O_EVTONLY | O_SYMLINK | O_CLOEXEC | O_NONBLOCK;
    int fd = open(path, flags);
    struct stat before_retry;
    bool retried = false;
    if (fd == -1 && errno == EACCES) {
        if (lstat(path, &before_retry) == -1) return -1;
        if (S_ISDIR(before_retry.st_mode)) {
            /* Search permission is enough; the watcher never lists the directory. */
            fd = open(path, flags | O_SEARCH);
        } else if (S_ISREG(before_retry.st_mode)) {
            /* A file may grant write but not read access. Never truncate or write it here. */
            fd = open(path, flags | O_WRONLY);
        } else {
            errno = EACCES;
            return -1;
        }
        retried = true;
    }
    if (fd == -1) return -1;
    int error;
    if (fstat(fd, opened) == -1) error = errno;
    else if (retried && !same_vnode(&before_retry, opened)) error = ESTALE;
    else return fd;
    (void)close(fd);
    errno = error;
    return -1;
}

static int arm_watch(queue *current, registration *watch, const char *path, const struct stat *opened, bool changes) {
    const size_t fd = (size_t)watch->fd;
    if (fd >= current->capacity) {
        const size_t capacity = 2 * (fd + 1); /* fd has type int on both supported 64-bit architectures. */
        registration **grown = realloc(current->by_fd, capacity * sizeof(*grown));
        if (grown == NULL) return UV_ENOMEM;
        for (size_t i = current->capacity; i < capacity; ++i) grown[i] = NULL;
        current->by_fd = grown;
        current->capacity = capacity;
    }
    if (current->cookie == UINT64_MAX) return uv_translate_sys_error(EOVERFLOW);
    watch->cookie = ++current->cookie;
    struct kevent64_s change;
    uint32_t notes = topology_notes;
    if (changes && S_ISDIR(opened->st_mode)) notes |= NOTE_WRITE;
    if (changes && S_ISREG(opened->st_mode)) notes |= file_change_notes;
    EV_SET64(&change, fd, EVFILT_VNODE, EV_ADD | EV_CLEAR, notes, 0, watch->cookie, 0, 0);
    if (kevent64(current->fd, &change, 1, NULL, 0, KEVENT_FLAG_IMMEDIATE, NULL) == -1) {
        return uv_translate_sys_error(errno);
    }
    struct stat at_path;
    if (lstat(path, &at_path) == -1) return uv_translate_sys_error(errno);
    if (!same_vnode(opened, &at_path)) return -ESTALE;

    watch->watch_queue = current;
    watch->next = current->head;
    if (current->head != NULL) current->head->previous = watch;
    current->head = watch;
    current->by_fd[fd] = watch;
    return 0;
}

static napi_status create_watch_handle(napi_env env, registration *watch, napi_value callback,
    const struct stat *opened, napi_value *result, bool *owned_by_close) {
    napi_value close_function;
    napi_status status = napi_create_function(env, "close", NAPI_AUTO_LENGTH, close_watch, watch, &close_function);
    if (status == napi_ok) status = napi_add_finalizer(env, close_function, watch, finalize_watch, NULL, NULL);
    if (status != napi_ok) return status;
    *owned_by_close = true;
    status = napi_create_reference(env, close_function, 1, &watch->close_function);
    if (status == napi_ok) status = napi_create_reference(env, callback, 1, &watch->callback);
    napi_value resource_name;
    if (status == napi_ok) status = napi_create_string_utf8(env, "DarwinPathWatch", NAPI_AUTO_LENGTH, &resource_name);
    if (status == napi_ok) status = napi_async_init(env, NULL, resource_name, &watch->context);
    napi_value dev;
    napi_value ino;
    if (status == napi_ok) status = napi_create_bigint_int64(env, opened->st_dev, &dev);
    if (status == napi_ok) status = napi_create_bigint_uint64(env, opened->st_ino, &ino);
    if (status == napi_ok) status = napi_create_object(env, result);
    if (status == napi_ok) {
        const napi_property_descriptor properties[] = {
            {.utf8name = "close", .value = close_function, .attributes = napi_default_jsproperty},
            {.utf8name = "dev", .value = dev, .attributes = napi_default_jsproperty},
            {.utf8name = "ino", .value = ino, .attributes = napi_default_jsproperty},
        };
        status = napi_define_properties(env, *result, sizeof(properties) / sizeof(properties[0]), properties);
    }
    return status;
}

static napi_value watch_path(napi_env env, napi_callback_info info) {
    napi_value args[3];
    size_t arg_count = 3;
    void *data;
    napi_status status = napi_get_cb_info(env, info, &arg_count, args, NULL, &data);
    if (status != napi_ok) return api_failure(env, status);
    char path[PATH_MAX];
    size_t length;
    bool changes;
    napi_valuetype callback_type;
    if (arg_count != 3 || napi_get_value_string_utf8(env, args[0], NULL, 0, &length) != napi_ok
        || napi_get_value_bool(env, args[1], &changes) != napi_ok
        || napi_typeof(env, args[2], &callback_type) != napi_ok || callback_type != napi_function) {
        (void)napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "Expected watch(path, changes, notify)");
        return NULL;
    }
    if (length >= sizeof(path)) return throw_system_error(env, UV_ENAMETOOLONG);
    status = napi_get_value_string_utf8(env, args[0], path, sizeof(path), &length);
    if (status != napi_ok) return api_failure(env, status);
    if (memchr(path, '\0', length) != NULL) return throw_system_error(env, UV_EINVAL);

    struct stat opened;
    const int fd = open_watch_path(path, &opened);
    if (fd == -1) return throw_system_error(env, uv_translate_sys_error(errno));
    registration *watch = calloc(1, sizeof(*watch));
    if (watch == NULL) {
        (void)close(fd);
        return throw_system_error(env, UV_ENOMEM);
    }
    watch->fd = fd;
    napi_value result;
    bool owned_by_close = false;
    status = create_watch_handle(env, watch, args[2], &opened, &result, &owned_by_close);
    binding *state = data;
    int error = 0;
    if (status == napi_ok) {
        if (state->active == NULL) error = start_queue(state);
        if (error == 0) error = arm_watch(state->active, watch, path, &opened, changes);
        if (error == 0) return result;
        if (state->active != NULL && state->active->head == NULL) stop_queue(state->active);
    }
    (void)close(fd);
    destroy_context(env, watch);
    if (watch->callback != NULL) (void)napi_delete_reference(env, watch->callback);
    if (watch->close_function != NULL) (void)napi_delete_reference(env, watch->close_function);
    if (!owned_by_close) free(watch);
    return error != 0 ? throw_system_error(env, error) : api_failure(env, status);
}

/* Node's registration macro declares the entry point but not the API version getter. */
NAPI_MODULE_EXPORT int32_t NODE_API_MODULE_GET_API_VERSION(void);

NAPI_MODULE_INIT() {
    binding *state = calloc(1, sizeof(*state));
    if (state == NULL) return throw_system_error(env, UV_ENOMEM);
    state->env = env;
    napi_status status = napi_get_uv_event_loop(env, &state->loop);
    napi_value function;
    if (status == napi_ok) status = napi_create_function(env, "watch", NAPI_AUTO_LENGTH, watch_path, state, &function);
    if (status == napi_ok) status = napi_add_async_cleanup_hook(env, cleanup_binding, state, NULL);
    if (status != napi_ok) {
        free(state);
        return api_failure(env, status);
    }
    const napi_property_descriptor property = {
        .utf8name = "watch", .value = function, .attributes = napi_default_jsproperty,
    };
    status = napi_define_properties(env, exports, 1, &property);
    return status == napi_ok ? exports : api_failure(env, status);
}
