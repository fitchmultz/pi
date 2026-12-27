#include <pthread.h>
#include <stdatomic.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#include "../../clipboard.h"

typedef struct {
    clipboard_job result;
    atomic_bool abandoned;
    bool finished;
    // A duplicate keeps shutdown from racing descriptor reuse when libxcb closes its socket.
    int socket;
} clipboard_request;

static void read_clipboard(clipboard_request* request);
static pthread_mutex_t worker_mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_once_t worker_once = PTHREAD_ONCE_INIT;
static pthread_cond_t worker_changed;
static bool worker_ready, worker_busy;
// Allow one replacement for an uninterruptible resolver or authority-file read, never unbounded threads.
static unsigned abandoned_readers;
static int (*signal_worker)(pthread_cond_t*);
static int (*wait_for_worker)(pthread_cond_t*, pthread_mutex_t*, const struct timespec*);

static void initialize_worker_condition(void) {
    // Unversioned ELF imports otherwise bind obsolete condition variables on glibc x64.
    int (*initialize)(pthread_cond_t*, const pthread_condattr_t*) = node_symbol("pthread_cond_init");
    signal_worker = node_symbol("pthread_cond_signal");
    wait_for_worker = node_symbol("pthread_cond_timedwait");
    if (!initialize || !signal_worker || !wait_for_worker) return;
    pthread_condattr_t attributes;
    if (pthread_condattr_init(&attributes) != 0) return;
    worker_ready = pthread_condattr_setclock(&attributes, CLOCK_MONOTONIC) == 0 &&
        initialize(&worker_changed, &attributes) == 0;
    pthread_condattr_destroy(&attributes);
}

static void* read_on_private_thread(void* data) {
    clipboard_request* request = data;
    read_clipboard(request);
    pthread_mutex_lock(&worker_mutex);
    if (request->socket >= 0) close(request->socket);
    if (atomic_load(&request->abandoned)) {
        abandoned_readers--;
        free(request->result.data);
        free(request);
    } else {
        request->finished = true;
        signal_worker(&worker_changed);
    }
    pthread_mutex_unlock(&worker_mutex);
    return 0;
}

static void clipboard_execute(clipboard_job* job) {
    pthread_once(&worker_once, initialize_worker_condition);
    if (!worker_ready) return;
    pthread_mutex_lock(&worker_mutex);
    if (worker_busy || abandoned_readers >= 2) {
        pthread_mutex_unlock(&worker_mutex);
        return;
    }
    clipboard_request* request = calloc(1, sizeof(*request));
    if (!request) {
        pthread_mutex_unlock(&worker_mutex);
        return;
    }
    request->result.operation = job->operation;
    request->socket = -1;
    atomic_init(&request->abandoned, false);
    struct timespec deadline;
    clock_gettime(CLOCK_MONOTONIC, &deadline);
    deadline.tv_sec += 3; // Allow the two-second transfer deadline to report its own error first.
    pthread_t thread;
    if (pthread_create(&thread, 0, read_on_private_thread, request) == 0) {
        pthread_detach(thread);
        worker_busy = true;
        while (!request->finished && wait_for_worker(&worker_changed, &worker_mutex, &deadline) == 0) {}
        worker_busy = false;
        if (!request->finished) {
            // Wake blocking libxcb setup or flush without cancelling inside the library.
            atomic_store(&request->abandoned, true);
            abandoned_readers++;
            if (request->socket >= 0) shutdown(request->socket, SHUT_RDWR);
            pthread_mutex_unlock(&worker_mutex);
            return; // Only the detached reader owns this request now.
        }
        job->data = request->result.data;
        job->length = request->result.length;
        job->format = request->result.format;
        job->error = request->result.error;
    }
    free(request);
    pthread_mutex_unlock(&worker_mutex);
}
