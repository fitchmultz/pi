/* Test-only dyld interposer: fail the first real vnode event read. */
#include <errno.h>
#include <stdatomic.h>
#include <sys/event.h>

static atomic_flag fired = ATOMIC_FLAG_INIT;

static int fail_vnode_read(int fd, const struct kevent64_s *changes, int nchanges,
    struct kevent64_s *events, int nevents, unsigned int flags, const struct timespec *timeout) {
    const int count = kevent64(fd, changes, nchanges, events, nevents, flags, timeout);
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
} interpose __attribute__((used, section("__DATA,__interpose"))) = {fail_vnode_read, kevent64};
