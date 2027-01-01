/* Test-only dyld interposer: fail the first real vnode event read, or race EV_ADD against replacement. */
#include <errno.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/event.h>
#include <sys/stat.h>

static atomic_flag fired = ATOMIC_FLAG_INIT;

static int interpose_kevent(int fd, const struct kevent64_s *changes, int nchanges,
    struct kevent64_s *events, int nevents, unsigned int flags, const struct timespec *timeout) {
    const int count = kevent64(fd, changes, nchanges, events, nevents, flags, timeout);
    const char *target = getenv("CHORD_DARWIN_WATCH_TEST_TARGET");
    const char *moved = getenv("CHORD_DARWIN_WATCH_TEST_MOVED");
    if (target != NULL && moved != NULL) {
        if (count >= 0 && nchanges == 1 && changes[0].filter == EVFILT_VNODE && (changes[0].flags & EV_ADD) != 0 &&
            !atomic_flag_test_and_set_explicit(&fired, memory_order_relaxed)) {
            if (rename(target, moved) == -1 || mkdir(target, 0700) == -1) return -1;
        }
        return count;
    }
    if (count > 0 && events[0].filter == EVFILT_VNODE &&
        !atomic_flag_test_and_set_explicit(&fired, memory_order_relaxed)) {
        errno = EIO;
        return -1;
    }
    return count;
}

static const struct {
    __typeof__(&kevent64) replacement;
    __typeof__(&kevent64) original;
} interpose __attribute__((used, section("__DATA,__interpose"))) = {interpose_kevent, kevent64};
