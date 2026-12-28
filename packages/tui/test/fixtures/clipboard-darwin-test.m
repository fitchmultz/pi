#import <AppKit/AppKit.h>
#include <stdlib.h>
#include <string.h>

#define CHECK(expr) do { if (!(expr)) abort(); } while (false)

// Replace the selector in this translation unit. No call reaches the system pasteboard.
@interface NSPasteboard (ClipboardFixture)
+ (NSPasteboard*)throwingPasteboard;
@end

@implementation NSPasteboard (ClipboardFixture)
+ (NSPasteboard*)throwingPasteboard {
    @throw [NSException exceptionWithName:NSInternalInconsistencyException reason:@"fixture" userInfo:nil];
}
@end

// Apple libc permits null pointers on zero-byte copies, but C23 does not.
static void* checked_copy(void* dest, const void* source, size_t length) {
    CHECK(dest && source);
    return memcpy(dest, source, length);
}

#define generalPasteboard throwingPasteboard
#undef memcpy
#define memcpy checked_copy
#include "../../native/darwin/src/darwin-platform.m"
#undef memcpy
#undef generalPasteboard

int main(void) {
    @autoreleasepool {
        clipboard_job write = {.operation = CLIPBOARD_WRITE};
        clipboard_copy(&write, "abc", 3, CLIPBOARD_UTF8);
        CHECK(write.data);
        execute_clipboard_work(nullptr, &write);
        CHECK(write.error && !write.data && !write.length);

        clipboard_job empty = {};
        clipboard_copy(&empty, nullptr, 0, CLIPBOARD_UTF8);
        CHECK(!empty.error && empty.data && !empty.length && empty.format == CLIPBOARD_UTF8);
        clipboard_free(empty.data);

        clipboard_job invalid = {};
        clipboard_copy(&invalid, nullptr, 1, CLIPBOARD_BUFFER);
        CHECK(invalid.error && !invalid.data);

        clipboard_job bytes = {};
        clipboard_copy(&bytes, "abc", 3, CLIPBOARD_BUFFER);
        CHECK(!bytes.error && bytes.length == 3 && memcmp(bytes.data, "abc", 3) == 0);
        clipboard_free(bytes.data);
    }
    return 0;
}
