#include <xcb/xcb.h>
#include <string.h>
#include <xcb/xcbext.h>
#include <X11/Xauth.h>
#define HASXDMAUTH
#include <X11/Xdmcp.h>
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netdb.h>
#include <poll.h>
#include <stdio.h>
#include <sys/un.h>
#include <time.h>
#include "clipboard-worker.h"

#define MAX_CLIPBOARD_BYTES (50u * 1024u * 1024u)
#define CLIPBOARD_TIMEOUT_MS 2000
#define XDM_AUTH "XDM-AUTHORIZATION-1"
#define MIT_AUTH "MIT-MAGIC-COOKIE-1"

static const char* const text_types[] = {
    "text/plain;charset=utf-8", "text/plain;charset=UTF-8", "UTF8_STRING", "text/plain", "STRING",
};
static const char* const image_types[] = {
    "image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp", "image/tiff",
};

static int64_t monotonic_ms(void) {
    struct timespec now;
    int64_t ms;
    if (clock_gettime(CLOCK_MONOTONIC, &now) != 0 ||
        ckd_mul(&ms, now.tv_sec, 1000) || ckd_add(&ms, ms, now.tv_nsec / 1000000)) return -1;
    return ms;
}

static int remaining_ms(int64_t deadline) {
    int64_t now = monotonic_ms();
    if (now < 0) return -1;
    if (now >= deadline) return 0;
    int64_t remaining = deadline - now;
    return remaining > INT_MAX ? INT_MAX : (int)remaining;
}

typedef struct {
    unsigned char* data;
    size_t length;
    uint32_t items;
    uint8_t format;
    xcb_atom_t type;
} property_data;

typedef struct {
    xcb_connection_t* connection;
    xcb_window_t window;
    xcb_atom_t clipboard;
    xcb_atom_t property;
    xcb_atom_t targets;
    xcb_atom_t incr;
    int64_t deadline;
} x11_clipboard;

static bool append_bytes(property_data* result, const unsigned char* bytes, size_t length) {
    if ((length && !bytes) || result->length > MAX_CLIPBOARD_BYTES ||
        length > MAX_CLIPBOARD_BYTES - result->length) return false;
    unsigned char* data = realloc(result->data, result->length + length + 1);
    if (!data) return false;
    if (length) memcpy(data + result->length, bytes, length);
    result->length += length;
    data[result->length] = 0;
    result->data = data;
    return true;
}

// Share one deadline across discovery, replies, and incremental chunks.
// Connection setup and flushing are libxcb calls on the private thread.
static bool wait_for_input(x11_clipboard* clipboard) {
    for (;;) {
        int remaining = remaining_ms(clipboard->deadline);
        if (remaining <= 0 || xcb_connection_has_error(clipboard->connection)) return false;
        struct pollfd descriptor = {xcb_get_file_descriptor(clipboard->connection), POLLIN, 0};
        int ready = poll(&descriptor, 1, remaining);
        if (ready >= 0) return ready && (descriptor.revents & POLLIN);
        if (errno != EINTR) return false;
    }
}

static void* wait_for_reply(x11_clipboard* clipboard, unsigned sequence) {
    if (xcb_flush(clipboard->connection) <= 0) return nullptr;
    while (remaining_ms(clipboard->deadline) > 0) {
        void* reply = nullptr;
        xcb_generic_error_t* error = nullptr;
        if (xcb_poll_for_reply(clipboard->connection, sequence, &reply, &error)) {
            free(error);
            return reply;
        }
        if (!wait_for_input(clipboard)) break;
    }
    xcb_discard_reply(clipboard->connection, sequence);
    return nullptr;
}

static xcb_generic_event_t* wait_for_event(x11_clipboard* clipboard, uint8_t type) {
    if (xcb_flush(clipboard->connection) <= 0) return nullptr;
    while (remaining_ms(clipboard->deadline) > 0) {
        xcb_generic_event_t* event = xcb_poll_for_event(clipboard->connection);
        if (event) {
            if ((event->response_type & 0x7f) == type) return event;
            free(event);
        } else if (!wait_for_input(clipboard)) {
            break;
        }
    }
    return nullptr;
}

static bool read_property(x11_clipboard* clipboard, bool remove, property_data* result) {
    xcb_get_property_cookie_t cookie = xcb_get_property(
        clipboard->connection, remove, clipboard->window, clipboard->property,
        XCB_GET_PROPERTY_TYPE_ANY, 0, MAX_CLIPBOARD_BYTES / 4
    );
    xcb_get_property_reply_t* reply = wait_for_reply(clipboard, cookie.sequence);
    if (!reply) return false;
    bool copied = false;
    bool valid_format = reply->format == 8 || reply->format == 16 || reply->format == 32;
    uint64_t length = (uint64_t)reply->value_len * (reply->format / 8);
    if (reply->bytes_after == 0 && reply->type != XCB_NONE && valid_format &&
        length <= MAX_CLIPBOARD_BYTES && length <= (uint64_t)reply->length * 4) {
        result->type = reply->type;
        result->format = reply->format;
        result->items = reply->value_len;
        copied = append_bytes(result, xcb_get_property_value(reply), (size_t)length);
    }
    free(reply);
    return copied;
}

static bool append_property(property_data* result, const property_data* chunk) {
    if ((chunk->format != 8 && chunk->format != 16 && chunk->format != 32) ||
        chunk->type == XCB_NONE ||
        (uint64_t)chunk->items * (chunk->format / 8) != chunk->length ||
        (result->type != XCB_NONE && (result->type != chunk->type || result->format != chunk->format)) ||
        chunk->items > UINT32_MAX - result->items) return false;
    if (!append_bytes(result, chunk->data, chunk->length)) return false;
    result->type = chunk->type;
    result->format = chunk->format;
    result->items += chunk->items;
    return true;
}

static bool request_selection(x11_clipboard* clipboard, xcb_atom_t target, property_data* result) {
    *result = (property_data){};
    xcb_delete_property(clipboard->connection, clipboard->window, clipboard->property);
    xcb_convert_selection(
        clipboard->connection, clipboard->window, clipboard->clipboard,
        target, clipboard->property, XCB_CURRENT_TIME
    );

    while (true) {
        xcb_selection_notify_event_t* event = (xcb_selection_notify_event_t*)wait_for_event(clipboard, XCB_SELECTION_NOTIFY);
        if (!event) return false;
        bool matches = event->selection == clipboard->clipboard && event->target == target;
        bool received = event->property != XCB_NONE;
        free(event);
        if (!matches) continue;
        if (!received) return true; // No owner, or the owner does not offer this target.
        if (!read_property(clipboard, false, result)) return false;
        break;
    }
    if (result->type != clipboard->incr) return true;

    free(result->data);
    *result = (property_data){};
    xcb_delete_property(clipboard->connection, clipboard->window, clipboard->property);

    while (true) {
        xcb_property_notify_event_t* event = (xcb_property_notify_event_t*)wait_for_event(clipboard, XCB_PROPERTY_NOTIFY);
        if (!event) return false;
        bool matches = event->atom == clipboard->property && event->state == XCB_PROPERTY_NEW_VALUE;
        free(event);
        if (!matches) continue;

        property_data chunk = {};
        if (!read_property(clipboard, true, &chunk)) return false;
        bool appended = append_property(result, &chunk);
        bool finished = chunk.items == 0;
        free(chunk.data);
        if (!appended) return false;
        if (finished) return true;
    }
}

static xcb_atom_t intern_atom(x11_clipboard* clipboard, const char* name) {
    size_t length = strlen(name);
    if (length > UINT16_MAX) return XCB_NONE;
    xcb_intern_atom_cookie_t cookie = xcb_intern_atom(clipboard->connection, false, (uint16_t)length, name);
    xcb_intern_atom_reply_t* reply = wait_for_reply(clipboard, cookie.sequence);
    if (!reply) return XCB_NONE;
    xcb_atom_t atom = reply->atom;
    free(reply);
    return atom;
}

// xcb_connect hides the socket until after the blocking X11 handshake. Open it
// nonblocking and give the worker a shutdown handle before xcb_connect_to_fd.
static int connect_socket(const struct sockaddr* address, socklen_t length, int64_t deadline, int* out_errno) {
    int remaining = remaining_ms(deadline);
    if (remaining <= 0) {
        *out_errno = remaining < 0 ? EIO : ETIMEDOUT;
        return -1;
    }
    int fd = socket(address->sa_family, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        *out_errno = errno;
        return -1;
    }
    if (connect(fd, address, length) == 0) return fd;
    *out_errno = errno;
    if (*out_errno == EINPROGRESS) {
        struct pollfd descriptor = {fd, POLLOUT, 0};
        for (;;) {
            remaining = remaining_ms(deadline);
            if (remaining <= 0) {
                *out_errno = remaining < 0 ? EIO : ETIMEDOUT;
                break;
            }
            int ready = poll(&descriptor, 1, remaining);
            if (ready < 0) {
                if (errno == EINTR) continue;
                *out_errno = errno;
            } else if (!ready) {
                *out_errno = ETIMEDOUT;
            } else {
                int error;
                socklen_t size = sizeof(error);
                if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &size) < 0) *out_errno = errno;
                else if (error) *out_errno = error;
                else return fd;
            }
            break;
        }
    }
    close(fd);
    return -1;
}

// Keep the prebuild independent of glibc's versioned C23 integer parsers.
static int decimal_number(const char* digits) {
    if (!*digits) return -1;
    int number = 0;
    for (; *digits; digits++) {
        if (*digits < '0' || *digits > '9' ||
            ckd_mul(&number, number, 10) || ckd_add(&number, number, *digits - '0')) return -1;
    }
    return number;
}

// Conventional socket names end in X<display>. A custom name has no display number.
static int socket_display_number(const char* path) {
    const char* leaf = strrchr(path, '/');
    leaf = leaf ? leaf + 1 : path;
    return *leaf == 'X' ? decimal_number(leaf + 1) : -1;
}

// Older libxcb builds do not parse direct filesystem sockets. An existing path
// wins over the optional .screen suffix, and never falls back to abstract or TCP.
static int direct_socket(const char* path, int* display, int* screen, int64_t deadline) {
    struct sockaddr_un address = {.sun_family = AF_UNIX};
    int error;
    size_t length = strlen(path);
    if (!length) return -1;
    if (length < sizeof(address.sun_path)) {
        memcpy(address.sun_path, path, length + 1);
        int fd = connect_socket((struct sockaddr*)&address, sizeof(address), deadline, &error);
        if (fd >= 0) {
            *display = socket_display_number(path);
            return fd;
        }
        if (error != ENOENT && error != ENOTDIR) return -1;
    }
    const char* dot = strrchr(path, '.');
    if (!dot || dot == path || (size_t)(dot - path) >= sizeof(address.sun_path)) return -1;
    int number = decimal_number(dot + 1);
    if (number < 0) return -1;
    *screen = number;
    memcpy(address.sun_path, path, (size_t)(dot - path));
    address.sun_path[dot - path] = '\0';
    *display = socket_display_number(address.sun_path);
    return connect_socket((struct sockaddr*)&address, sizeof(address), deadline, &error);
}

static int display_socket(const char* name, char* host, int display, int64_t deadline) {
    if (display < 0) return -1;
    int error;
    // xcb_parse_display strips the protocol from host. Only an implicit transport may fall back to TCP.
    bool implicit = !strchr(name, '/');
    bool use_unix = strncmp(name, "unix/", 5) == 0 || strncmp(name, "unix:", 5) == 0;
    if (use_unix || (implicit && (!*host || strcmp(host, "unix") == 0))) {
        struct sockaddr_un address = {.sun_family = AF_UNIX};
        int length = snprintf(address.sun_path + 1, sizeof(address.sun_path) - 1, "/tmp/.X11-unix/X%d", display);
        if (length < 0 || (size_t)length >= sizeof(address.sun_path) - 1) return -1;
        static_assert(sizeof(address) <= (socklen_t)-1);
        size_t address_size = offsetof(struct sockaddr_un, sun_path) + 1u + (size_t)length;
        int fd = connect_socket((struct sockaddr*)&address, (socklen_t)address_size, deadline, &error);
        if (fd >= 0) return fd;
        memmove(address.sun_path, address.sun_path + 1, (size_t)length + 1);
        fd = connect_socket((struct sockaddr*)&address, sizeof(address), deadline, &error);
        if (fd >= 0 || *host || use_unix) return fd;
    }
    if (!*host) host = "localhost";
    if (display > 65535 - 6000) return -1;
    char service[6];
    int written = snprintf(service, sizeof(service), "%u", (unsigned)display + 6000u);
    if (written < 0 || (size_t)written >= sizeof(service)) return -1;
    struct addrinfo hints = {.ai_socktype = SOCK_STREAM, .ai_flags = AI_NUMERICSERV};
    if (strncmp(name, "inet/", 5) == 0) hints.ai_family = AF_INET;
    else if (strncmp(name, "inet6/", 6) == 0) hints.ai_family = AF_INET6;
    else if (!implicit && strncmp(name, "tcp/", 4) != 0) return -1;
    size_t length = strlen(host);
    if (length > 2 && host[0] == '[' && host[length - 1] == ']') {
        if (hints.ai_family == AF_INET) return -1;
        host[length - 1] = 0;
        host++;
        hints.ai_family = AF_INET6;
        hints.ai_flags |= AI_NUMERICHOST;
    }
    struct addrinfo* addresses;
    if (getaddrinfo(host, service, &hints, &addresses) != 0) return -1;
    int fd = -1;
    for (struct addrinfo* addr = addresses; addr && fd < 0; addr = addr->ai_next)
        fd = connect_socket(addr->ai_addr, addr->ai_addrlen, deadline, &error);
    freeaddrinfo(addresses);
    return fd;
}

static bool is_xdm(const Xauth* cookie) {
    return cookie->name_length == sizeof(XDM_AUTH) - 1 && !memcmp(cookie->name, XDM_AUTH, sizeof(XDM_AUTH) - 1);
}

// Match libxcb's authority lookup: Unix sockets and loopback use the local hostname.
static Xauth* display_cookie(int fd, int display) {
    struct sockaddr_storage peer = {};
    socklen_t peer_size = sizeof(peer);
    if (getpeername(fd, (struct sockaddr*)&peer, &peer_size) != 0) return nullptr;
    size_t length = 0;
    unsigned short family = FamilyLocal;
    char hostname[256] = {};
    const char* address = hostname;
    const struct in6_addr* ip6 = peer.ss_family == AF_INET6 ? &((struct sockaddr_in6*)&peer)->sin6_addr : nullptr;
    struct in_addr mapped;
    if (peer.ss_family == AF_INET || (ip6 && IN6_IS_ADDR_V4MAPPED(ip6))) {
        if (ip6) memcpy(&mapped, &ip6->s6_addr[12], sizeof(mapped));
        const struct in_addr* ip = ip6 ? &mapped : &((struct sockaddr_in*)&peer)->sin_addr;
        if (ip->s_addr != htonl(INADDR_LOOPBACK)) {
            family = XCB_FAMILY_INTERNET;
            address = (const char*)ip;
            length = sizeof(*ip);
        }
    } else if (ip6 && !IN6_IS_ADDR_LOOPBACK(ip6)) {
        family = XCB_FAMILY_INTERNET_6;
        address = (const char*)ip6;
        length = sizeof(*ip6);
    }
    if (family == FamilyLocal) {
        if (gethostname(hostname, sizeof(hostname) - 1) != 0) return nullptr;
        length = strlen(hostname);
    }
    char number[16] = {};
    // libXau matches any display when number_length is zero.
    int digits = display < 0 ? 0 : snprintf(number, sizeof(number), "%d", display);
    if (digits < 0 || (size_t)digits >= sizeof(number)) return nullptr;
    // XauGetBestAuthByAddr stops at the first XDM record even if its key is malformed.
    // Keep the first MIT match while looking for a usable, higher-priority XDM record.
    // libXau can reallocate its shared filename on the next call. A timed-out
    // reader can overlap its replacement, so copy under lock before any file I/O.
    pthread_mutex_lock(&worker_mutex);
    const char* borrowed = XauFileName();
    char* path = borrowed ? strdup(borrowed) : nullptr;
    pthread_mutex_unlock(&worker_mutex);
    if (!path) return nullptr;
    FILE* file = fopen(path, "re");
    free(path);
    if (!file) return nullptr;
    Xauth* best = nullptr;
    Xauth* entry;
    while ((entry = XauReadAuth(file))) {
        bool host_matches = entry->family == FamilyWild ||
            (entry->family == family && entry->address_length == length &&
                (!length || !memcmp(entry->address, address, length)));
        bool display_matches = !digits || !entry->number_length ||
            (entry->number_length == digits && !memcmp(entry->number, number, (size_t)digits));
        if (host_matches && display_matches) {
            // XDM stores an eight-byte identifier and a 56-bit key with a zero leading byte.
            if (is_xdm(entry) && entry->data_length == 16 && entry->data[8] == 0) {
                if (best) XauDisposeAuth(best);
                best = entry;
                break;
            }
            if (!best && entry->name_length == sizeof(MIT_AUTH) - 1 &&
                !memcmp(entry->name, MIT_AUTH, sizeof(MIT_AUTH) - 1)) {
                best = entry;
                continue;
            }
        }
        XauDisposeAuth(entry);
    }
    bool read_error = ferror(file) != 0;
    if (fclose(file) != 0 || read_error) {
        if (best) XauDisposeAuth(best);
        return nullptr;
    }
    return best;
}

// Neither memset_explicit nor explicit_bzero is available on every supported libc.
static void wipe_bytes(void* data, size_t size) {
    volatile unsigned char* bytes = data;
    for (size_t index = 0; index < size; index++) bytes[index] = 0;
}

// Match libxcb's XDM-AUTHORIZATION-1 client identifier and use libXdmcp for the wire format.
static bool xdm_authorization(int fd, const Xauth* cookie, unsigned char output[24]) {
    struct sockaddr_storage local = {};
    socklen_t length = sizeof(local);
    if (getsockname(fd, (struct sockaddr*)&local, &length) != 0) return false;
    if (local.ss_family != AF_UNIX && local.ss_family != AF_INET && local.ss_family != AF_INET6) return false;
    time_t now = time(nullptr);
    if (now == (time_t)-1) return false;
    unsigned char input[24] = {};
    memcpy(input, cookie->data, 8);
    if (local.ss_family == AF_UNIX) {
        static uint32_t nonce;
        pthread_mutex_lock(&worker_mutex);
        uint32_t address = htonl(UINT32_MAX - nonce++);
        pthread_mutex_unlock(&worker_mutex);
        uint16_t port = htons((uint16_t)getpid());
        memcpy(input + 8, &address, 4);
        memcpy(input + 12, &port, 2);
    } else if (local.ss_family == AF_INET) {
        const struct sockaddr_in* ip = (const struct sockaddr_in*)&local;
        memcpy(input + 8, &ip->sin_addr, 4);
        memcpy(input + 12, &ip->sin_port, 2);
    } else if (local.ss_family == AF_INET6) {
        const struct sockaddr_in6* ip = (const struct sockaddr_in6*)&local;
        // XDM has no native IPv6 representation; the address and port stay zero.
        if (IN6_IS_ADDR_V4MAPPED(&ip->sin6_addr)) {
            memcpy(input + 8, &ip->sin6_addr.s6_addr[12], 4);
            memcpy(input + 12, &ip->sin6_port, 2);
        }
    }
    uint32_t timestamp = htonl((uint32_t)now);
    memcpy(input + 14, &timestamp, 4);
    XdmcpWrap(input, (unsigned char*)cookie->data + 8, output, sizeof(input));
    wipe_bytes(input, sizeof(input));
    return true;
}

static bool open_clipboard(x11_clipboard* clipboard, clipboard_request* request) {
    *clipboard = (x11_clipboard){};
    int64_t now = monotonic_ms();
    if (now < 0 || ckd_add(&clipboard->deadline, now, CLIPBOARD_TIMEOUT_MS)) return false;
    bool opened = false;
    char* host = nullptr;
    Xauth* cookie = nullptr;
    unsigned char wrapped[24] = {};
    int screen_number = 0;
    int display = -1;
    const char* name = getenv("DISPLAY");
    if (!name || !*name) return false;
    int fd;
    // Retain the conventional unix:0[.screen] spelling alongside unix:<socket path>.
    bool unix_prefix = strncmp(name, "unix:", 5) == 0;
    bool unix_path = unix_prefix && strspn(name + 5, "0123456789.") != strlen(name + 5);
    if (*name == '/' || unix_path) {
        fd = direct_socket(*name == '/' ? name : name + 5, &display, &screen_number, clipboard->deadline);
    } else {
        // Since libxcb 1.16 unix:7 is parsed as the relative socket "7". Parse
        // only :7[.screen] and retain the explicit Unix transport in display_socket.
        if (!xcb_parse_display(unix_prefix ? name + 4 : name, &host, &display, &screen_number)) return false;
        fd = display_socket(name, host, display, clipboard->deadline);
    }
    if (fd < 0) goto cleanup;
    if (request) {
        pthread_mutex_lock(&worker_mutex);
        if (!atomic_load(&request->abandoned)) request->socket = fcntl(fd, F_DUPFD_CLOEXEC, 0);
        pthread_mutex_unlock(&worker_mutex);
        if (request->socket < 0) goto cleanup;
    }
    cookie = display_cookie(fd, display);
    xcb_auth_info_t auth;
    if (cookie) {
        auth = (xcb_auth_info_t){cookie->name_length, cookie->name, cookie->data_length, cookie->data};
        if (is_xdm(cookie)) {
            if (!xdm_authorization(fd, cookie, wrapped)) goto cleanup;
            auth.data = (char*)wrapped;
            auth.datalen = sizeof(wrapped);
        }
    }
    if (request && atomic_load(&request->abandoned)) goto cleanup;
    clipboard->connection = xcb_connect_to_fd(fd, cookie ? &auth : nullptr);
    fd = -1; // libxcb takes ownership even when the handshake fails.
    if (!clipboard->connection || xcb_connection_has_error(clipboard->connection)) goto cleanup;
    xcb_screen_iterator_t screens = xcb_setup_roots_iterator(xcb_get_setup(clipboard->connection));
    for (int i = 0; i < screen_number && screens.rem; i++) xcb_screen_next(&screens);
    if (!screens.rem) goto cleanup;

    clipboard->window = xcb_generate_id(clipboard->connection);
    uint32_t mask = XCB_EVENT_MASK_PROPERTY_CHANGE;
    xcb_create_window(
        clipboard->connection, XCB_COPY_FROM_PARENT, clipboard->window,
        screens.data->root, 0, 0, 1, 1, 0, XCB_WINDOW_CLASS_INPUT_OUTPUT,
        XCB_COPY_FROM_PARENT, XCB_CW_EVENT_MASK, &mask
    );
    clipboard->clipboard = intern_atom(clipboard, "CLIPBOARD");
    clipboard->property = intern_atom(clipboard, "PI_CLIPBOARD");
    clipboard->targets = intern_atom(clipboard, "TARGETS");
    clipboard->incr = intern_atom(clipboard, "INCR");
    opened = clipboard->clipboard && clipboard->property && clipboard->targets && clipboard->incr;

cleanup:
    if (!opened && clipboard->connection) {
        xcb_disconnect(clipboard->connection);
        clipboard->connection = nullptr;
    }
    wipe_bytes(wrapped, sizeof(wrapped));
    if (cookie) XauDisposeAuth(cookie);
    if (fd >= 0) close(fd);
    free(host);
    return opened;
}

static void close_clipboard(x11_clipboard* clipboard) {
    if (clipboard->connection) xcb_disconnect(clipboard->connection);
}

static bool preferred_target(x11_clipboard* clipboard, bool image, xcb_atom_t* target) {
    const char* const* types = image ? image_types : text_types;
    size_t type_count = image ? 6 : 5;
    xcb_atom_t wanted[6];
    for (size_t index = 0; index < type_count; index++) {
        wanted[index] = intern_atom(clipboard, types[index]);
        if (wanted[index] == XCB_NONE) return false;
    }

    property_data targets = {};
    bool received = request_selection(clipboard, clipboard->targets, &targets);
    bool valid = targets.type == XCB_ATOM_ATOM && targets.format == 32 &&
        targets.items == targets.length / sizeof(xcb_atom_t) && targets.length % sizeof(xcb_atom_t) == 0;
    if (received && valid) {
        xcb_atom_t* offered = (xcb_atom_t*)targets.data;
        for (size_t wanted_index = 0; wanted_index < type_count; wanted_index++) {
            for (uint32_t offered_index = 0; offered_index < targets.items; offered_index++) {
                if (offered[offered_index] == wanted[wanted_index]) {
                    free(targets.data);
                    *target = wanted[wanted_index];
                    return true;
                }
            }
        }
    }
    free(targets.data);
    // Some owners refuse TARGETS but still serve text directly.
    if (received && !image && targets.type == XCB_NONE) {
        *target = intern_atom(clipboard, "UTF8_STRING");
        return *target != XCB_NONE;
    }
    return received && (valid || targets.type == XCB_NONE);
}

static bool read_selection(x11_clipboard* clipboard, bool image, property_data* result) {
    xcb_atom_t target = XCB_NONE;
    bool received = preferred_target(clipboard, image, &target) &&
        (target == XCB_NONE || request_selection(clipboard, target, result));
    if (!received) {
        free(result->data);
        *result = (property_data){};
    }
    return received;
}

static void read_clipboard(clipboard_request* request) {
    clipboard_job* job = &request->result;
    x11_clipboard clipboard;
    if (!open_clipboard(&clipboard, request)) return;
    property_data contents = {};
    if (!read_selection(&clipboard, job->operation == CLIPBOARD_IMAGE, &contents)) {
        job->error = "Could not read X11 clipboard";
    } else {
        job->data = contents.data;
        job->length = contents.length;
        job->format = !contents.data ? CLIPBOARD_EMPTY : job->operation == CLIPBOARD_IMAGE
            ? CLIPBOARD_BUFFER : contents.type == XCB_ATOM_STRING ? CLIPBOARD_LATIN1 : CLIPBOARD_UTF8;
    }
    close_clipboard(&clipboard);
}

PI_NAPI_EXPORT napi_value napi_register_module_v1(napi_env env, napi_value exports) {
    set_function_export(env, exports, "getText", get_clipboard_text);
    set_function_export(env, exports, "getImage", get_clipboard_image);
    return exports;
}
