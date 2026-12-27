#import <AppKit/AppKit.h>
#include <assert.h>
#include <string.h>

// Apple libc permits memcpy(NULL, NULL, 0) at runtime even though C11 does not.
static void* checked_copy(void* dest, const void* source, size_t length) {
    assert(dest && source);
    return memcpy(dest, source, length);
}

#define memcpy checked_copy
#include "../../native/darwin/src/darwin-platform.m"
#undef memcpy

int main(void) {
    @autoreleasepool {
        clipboard_job empty = {0};
        clipboard_copy(&empty, NULL, 0, CLIPBOARD_UTF8);
        assert(!empty.error && empty.data && !empty.length && empty.format == CLIPBOARD_UTF8);
        clipboard_free(empty.data);

        clipboard_job invalid = {0};
        clipboard_copy(&invalid, NULL, 1, CLIPBOARD_BUFFER);
        assert(invalid.error && !invalid.data);

        clipboard_job bytes = {0};
        clipboard_copy(&bytes, "abc", 3, CLIPBOARD_BUFFER);
        assert(!bytes.error && bytes.length == 3 && memcmp(bytes.data, "abc", 3) == 0);
        clipboard_free(bytes.data);
    }
    return 0;
}
