#include <xcb/xcb.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <errno.h>
#include <unistd.h>
#include <X11/Xauth.h>

#define CHECK(expr) do { \
    if (!(expr)) { \
        fprintf(stderr, "%s:%d: check failed: %s\n", __FILE__, __LINE__, #expr); \
        abort(); \
    } \
} while (false)

// Track only allocations made by the clipboard implementation, not libxcb.
// This makes the partial-transfer leak regression deterministic, unlike RSS.
static void* allocations[64];
static size_t sizes[64];
static size_t allocated_bytes;
static size_t peak_bytes;

static void* tracked_realloc(void* pointer, size_t size) {
    size_t index = 0;
    while (index < 64 && allocations[index] != pointer) index++;
    CHECK(index < 64);
    void* result = realloc(pointer, size);
    if (result) {
        allocated_bytes = allocated_bytes - sizes[index] + size;
        sizes[index] = size;
        allocations[index] = result;
        if (allocated_bytes > peak_bytes) peak_bytes = allocated_bytes;
    }
    return result;
}

static void tracked_free(void* pointer) {
    for (size_t index = 0; pointer && index < 64; index++) {
        if (allocations[index] == pointer) {
            allocated_bytes -= sizes[index];
            sizes[index] = 0;
            allocations[index] = nullptr;
            break;
        }
    }
    free(pointer);
}

// Observe the real destination without ever contacting a desktop display owned by the host.
static const char* expected_socket;
static bool attempted;
static int checked_connect(int fd, const struct sockaddr* address, socklen_t length) {
    if (!expected_socket) return connect(fd, address, length);
    CHECK(length > offsetof(struct sockaddr_un, sun_path) && length <= sizeof(struct sockaddr_un));
    CHECK(address->sa_family == AF_UNIX);
    const char* path = ((const struct sockaddr_un*)address)->sun_path;
    size_t available = length - offsetof(struct sockaddr_un, sun_path);
    size_t expected = strlen(expected_socket);
    if (*path) {
        CHECK(expected < available && memcmp(path, expected_socket, expected + 1) == 0);
    } else {
        CHECK(expected == available - 1 && memcmp(path + 1, expected_socket, expected) == 0);
    }
    attempted = true;
    errno = ECONNREFUSED;
    return -1;
}

static char* checked_authority_name(void);
static FILE* checked_fopen(const char* path, const char* mode);
#define XauFileName checked_authority_name
#define fopen checked_fopen
#define connect checked_connect
#define realloc tracked_realloc
#define free tracked_free
#include "../../native/linux/src/linux-platform-x11.c"
#undef realloc
#undef free
#undef connect
#undef fopen
#undef XauFileName

static char* checked_authority_name(void) {
    CHECK(pthread_mutex_trylock(&worker_mutex) == EBUSY);
    return XauFileName();
}

static FILE* checked_fopen(const char* path, const char* mode) {
    // Another worker can overwrite libXau's borrowed name as soon as the lock is released.
    CHECK(pthread_mutex_trylock(&worker_mutex) == 0);
    CHECK(path != XauFileName());
    CHECK(pthread_mutex_unlock(&worker_mutex) == 0);
    return fopen(path, mode);
}

int main(int argc, char** argv) {
    if (argc != 2) return 1;
    if (strcmp(argv[1], "unix-display") == 0) {
        CHECK(socket_display_number("/tmp/X007") == 7);
        CHECK(socket_display_number("X2147483647") == INT_MAX);
        CHECK(socket_display_number("X2147483648") == -1);
        CHECK(socket_display_number("X12345678901234567890") == -1);
        CHECK(socket_display_number("X") == -1);
        CHECK(socket_display_number("X-1") == -1);
        CHECK(socket_display_number("X7.1") == -1);
        const char* displays[] = {"unix:0", "unix:7.0"};
        const char* sockets[] = {"/tmp/.X11-unix/X0", "/tmp/.X11-unix/X7"};
        for (size_t i = 0; i < 2; i++) {
            CHECK(setenv("DISPLAY", displays[i], 1) == 0);
            expected_socket = sockets[i];
            attempted = false;
            x11_clipboard clipboard;
            CHECK(!open_clipboard(&clipboard, nullptr));
            CHECK(attempted);
        }
        puts("validated");
        return 0;
    }
    if (strcmp(argv[1], "metadata") == 0) {
        xcb_atom_t atom = XCB_ATOM_STRING;
        property_data chunk = {
            .data = (unsigned char*)&atom, .length = sizeof(atom),
            .items = 1, .format = 32, .type = XCB_ATOM_ATOM,
        };
        property_data result = {};
        CHECK(append_property(&result, &chunk));
        CHECK(append_property(&result, &chunk));
        CHECK(result.length == 2 * sizeof(atom) && result.items == 2);

        chunk.format = 8;
        chunk.items = sizeof(atom);
        CHECK(!append_property(&result, &chunk));
        chunk.format = 32;
        chunk.items = 1;
        chunk.type = XCB_ATOM_STRING;
        CHECK(!append_property(&result, &chunk));
        chunk.type = XCB_ATOM_ATOM;
        chunk.length--;
        CHECK(!append_property(&result, &chunk));
        CHECK(result.length == 2 * sizeof(atom) && result.items == 2);

        // The terminating chunk must agree with the preceding metadata too.
        chunk.length = chunk.items = 0;
        chunk.format = 8;
        CHECK(!append_property(&result, &chunk));
        chunk.format = 32;
        CHECK(append_property(&result, &chunk));
        tracked_free(result.data);
        CHECK(allocated_bytes == 0);
        puts("validated");
        return 0;
    }
    if (strcmp(argv[1], "text") == 0 || strcmp(argv[1], "image") == 0) {
        x11_clipboard clipboard;
        CHECK(open_clipboard(&clipboard, nullptr));
        property_data result = {};
        bool received = read_selection(&clipboard, strcmp(argv[1], "image") == 0, &result);
        close_clipboard(&clipboard);
        CHECK(!received);
        CHECK(!result.data && !result.length);
        CHECK(peak_bytes >= 8192); // Both the received chunk and accumulated data were allocated.
        CHECK(allocated_bytes == 0);
        puts("clean");
        return 0;
    }

    x11_clipboard clipboard;
    CHECK(open_clipboard(&clipboard, nullptr));
    xcb_connection_t* connection = clipboard.connection;
    xcb_atom_t text = intern_atom(&clipboard, "UTF8_STRING");
    xcb_atom_t image = intern_atom(&clipboard, "image/png");
    xcb_set_selection_owner(connection, clipboard.window, clipboard.clipboard, XCB_CURRENT_TIME);
    // Wait for the server to process selection ownership before reporting ready.
    CHECK(intern_atom(&clipboard, "READY") != XCB_NONE);
    puts("ready");
    CHECK(fflush(stdout) == 0);

    xcb_window_t requestor = XCB_NONE;
    xcb_atom_t property = XCB_NONE;
    xcb_atom_t target = XCB_NONE;
    bool sent_chunk = false;
    xcb_generic_event_t* event;
    while ((event = xcb_wait_for_event(connection))) {
        uint8_t type = event->response_type & 0x7f;
        if (type == XCB_SELECTION_REQUEST) {
            xcb_selection_request_event_t* request = (xcb_selection_request_event_t*)event;
            puts("requested");
            CHECK(fflush(stdout) == 0);
            if (strcmp(argv[1], "idle") == 0) {
                free(event);
                continue;
            }
            xcb_atom_t response_property = request->property;
            if (strcmp(argv[1], "direct-text") == 0) {
                if (request->target == text) {
                    const char value[] = "café 日本語";
                    xcb_change_property(connection, XCB_PROP_MODE_REPLACE, request->requestor,
                        request->property, text, 8, sizeof(value) - 1, value);
                } else {
                    response_property = XCB_NONE;
                }
            } else if (request->target == clipboard.targets) {
                xcb_atom_t targets[] = {text, image};
                xcb_change_property(connection, XCB_PROP_MODE_REPLACE, request->requestor,
                    request->property, XCB_ATOM_ATOM, 32, 2, targets);
            } else {
                requestor = request->requestor;
                property = request->property;
                target = request->target;
                uint32_t mask = XCB_EVENT_MASK_PROPERTY_CHANGE;
                xcb_change_window_attributes(connection, requestor, XCB_CW_EVENT_MASK, &mask);
                uint32_t length = 8192;
                xcb_change_property(connection, XCB_PROP_MODE_REPLACE, requestor,
                    property, clipboard.incr, 32, 1, &length);
            }
            union {
                xcb_selection_notify_event_t selection;
                char bytes[32];
            } notification = { .selection = {
                .response_type = XCB_SELECTION_NOTIFY,
                .time = request->time,
                .requestor = request->requestor,
                .selection = request->selection,
                .target = request->target,
                .property = response_property,
            } };
            xcb_send_event(connection, false, request->requestor, XCB_EVENT_MASK_NO_EVENT, notification.bytes);
            xcb_flush(connection);
        } else if (type == XCB_PROPERTY_NOTIFY) {
            xcb_property_notify_event_t* notification = (xcb_property_notify_event_t*)event;
            if (notification->window == requestor && notification->atom == property &&
                notification->state == XCB_PROPERTY_DELETE) {
                if (!sent_chunk) {
                    unsigned char chunk[4096] = {};
                    xcb_change_property(connection, XCB_PROP_MODE_REPLACE, requestor, property, target, 8, sizeof(chunk), chunk);
                    sent_chunk = true;
                } else if (strcmp(argv[1], "invalid") == 0) {
                    // Reject the terminating chunk after allocating the preceding data.
                    xcb_change_property(connection, XCB_PROP_MODE_REPLACE, requestor, property, XCB_ATOM_ATOM, 32, 0, nullptr);
                } // Otherwise never finish the transfer; the reader must time out.
                xcb_flush(connection);
            }
        }
        free(event);
    }
    close_clipboard(&clipboard);
}
