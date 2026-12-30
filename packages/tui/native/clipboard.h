#ifndef PI_CLIPBOARD_H
#define PI_CLIPBOARD_H

#include "napi.h"
#if defined(_WIN32) && (!defined(__STDC_VERSION__) || __STDC_VERSION__ < 202311L)
// The Windows prebuild still uses C11, including on MSVC.
#if defined(_MSC_VER) && !defined(__clang__)
#include <intsafe.h>
#define ckd_add(result, a, b) FAILED(SizeTAdd((a), (b), (result)))
#define ckd_mul(result, a, b) FAILED(SizeTMult((a), (b), (result)))
#else
#define ckd_add(result, a, b) __builtin_add_overflow((a), (b), (result))
#define ckd_mul(result, a, b) __builtin_mul_overflow((a), (b), (result))
#endif
#else
#include "compat_c23.h"
#include <stdlib.h>
#endif

typedef enum { CLIPBOARD_TEXT, CLIPBOARD_IMAGE, CLIPBOARD_WRITE, CLIPBOARD_FILES } clipboard_operation;
// CLIPBOARD_PATHS stores concatenated, NUL-terminated UTF-8 paths in clipboard_job.data.
typedef enum {
    CLIPBOARD_UNAVAILABLE,
    CLIPBOARD_EMPTY,
    CLIPBOARD_UTF8,
    CLIPBOARD_LATIN1,
    CLIPBOARD_UTF16,
    CLIPBOARD_BUFFER,
    CLIPBOARD_PATHS
} clipboard_format;

typedef struct {
    napi_async_work work;
    napi_deferred deferred;
    clipboard_operation operation;
    clipboard_format format;
    void* data;
    size_t length;
    const char* error;
} clipboard_job;

// Only this function runs on the worker thread. It must not call N-API.
static void clipboard_execute(clipboard_job* job);

static inline void* clipboard_alloc(size_t size) {
    if (!size) return nullptr;
#ifdef _WIN32
    return GlobalAlloc(GPTR, size);
#else
    return calloc(1, size);
#endif
}

static inline void clipboard_free(void* data) {
#ifdef _WIN32
    if (data) GlobalFree(data);
#else
    free(data);
#endif
}

#ifdef PI_CLIPBOARD_WRITE
static inline void clipboard_copy(clipboard_job* job, const void* data, size_t length, clipboard_format format) {
    if (length && !data) {
        job->error = "Missing clipboard data";
        return;
    }
    job->data = clipboard_alloc(length ? length : 1);
    if (!job->data) {
        job->error = "Out of memory";
        return;
    }
#ifdef _WIN32
    volatile uint8_t* target = job->data;
    const volatile uint8_t* source = data;
    for (size_t index = 0; index < length; index++) target[index] = source[index];
#else
    if (length) memcpy(job->data, data, length);
#endif
    job->length = format == CLIPBOARD_UTF16 ? length / sizeof(uint16_t) : length;
    job->format = format;
}
#endif

static inline void PI_NAPI_CALL execute_clipboard_work(napi_env env, void* data) {
    (void)env;
    clipboard_execute(data);
}

static inline napi_status create_clipboard_paths_value(
    napi_env env,
    const clipboard_job* job,
    napi_create_string_utf8_fn create_string,
    napi_value* result
) {
    napi_create_array_fn create_array;
    PI_LOAD_SYMBOL(create_array, "napi_create_array");
    napi_set_element_fn set_element;
    PI_LOAD_SYMBOL(set_element, "napi_set_element");
    if (!create_array || !set_element || !create_string || create_array(env, result) != napi_ok) {
        return napi_generic_failure;
    }
    if (!job->length) return napi_ok;
    if (!job->data || job->length > PTRDIFF_MAX) return napi_invalid_arg;

    const char* cursor = job->data;
    const char* end = cursor + job->length;
    for (uint32_t index = 0; cursor < end; index++) {
        const char* terminator = cursor;
        while (terminator < end && *terminator != '\0') terminator++;
        if (terminator == end || index == UINT32_MAX) return napi_invalid_arg;

        napi_value item;
        if (create_string(env, cursor, (size_t)(terminator - cursor), &item) != napi_ok ||
            set_element(env, *result, index, item) != napi_ok) {
            return napi_generic_failure;
        }
        cursor = terminator + 1;
    }
    return napi_ok;
}

static inline napi_status create_clipboard_value(
    napi_env env, const clipboard_job* job, napi_create_string_utf8_fn create_string, napi_value* result
) {
    switch (job->format) {
        case CLIPBOARD_UNAVAILABLE: // Includes successful writes.
            *result = undefined_value(env);
            break;
        case CLIPBOARD_EMPTY:
            *result = null_value(env);
            break;
        case CLIPBOARD_PATHS:
            return create_clipboard_paths_value(env, job, create_string, result);
        case CLIPBOARD_BUFFER: {
            napi_create_buffer_copy_fn create_buffer;
            PI_LOAD_SYMBOL(create_buffer, "napi_create_buffer_copy");
            return create_buffer ? create_buffer(env, job->length, job->data, nullptr, result) : napi_generic_failure;
        }
        case CLIPBOARD_UTF16: {
            napi_create_string_utf16_fn create_utf16;
            PI_LOAD_SYMBOL(create_utf16, "napi_create_string_utf16");
            return create_utf16 ? create_utf16(env, job->data, job->length, result) : napi_generic_failure;
        }
        case CLIPBOARD_LATIN1:
        case CLIPBOARD_UTF8:
            if (job->format == CLIPBOARD_LATIN1) PI_LOAD_SYMBOL(create_string, "napi_create_string_latin1");
            return create_string ? create_string(env, job->data, job->length, result) : napi_generic_failure;
        default:
            return napi_invalid_arg;
    }
    return *result ? napi_ok : napi_generic_failure;
}

static inline void PI_NAPI_CALL complete_clipboard_work(napi_env env, napi_status status, void* data) {
    clipboard_job* job = data;
    napi_create_string_utf8_fn create_string;
    PI_LOAD_SYMBOL(create_string, "napi_create_string_utf8");
    napi_value result = nullptr;
    if (status != napi_ok) job->error = "Clipboard operation cancelled";
    if (!job->error && create_clipboard_value(env, job, create_string, &result) != napi_ok) {
        job->error = "Could not create clipboard value";
    }
    if (job->error) {
        napi_create_error_fn create_error;
        PI_LOAD_SYMBOL(create_error, "napi_create_error");
        napi_value message;
        if (!create_string || create_string(env, job->error, NAPI_AUTO_LENGTH, &message) != napi_ok) {
            result = undefined_value(env);
        } else if (!create_error || create_error(env, nullptr, message, &result) != napi_ok) {
            result = message;
        }
    }
    napi_settle_deferred_fn settle;
    PI_LOAD_SYMBOL(settle, job->error ? "napi_reject_deferred" : "napi_resolve_deferred");
    bool settled = settle && result && settle(env, job->deferred, result) == napi_ok;
    napi_async_work_fn delete_work;
    PI_LOAD_SYMBOL(delete_work, "napi_delete_async_work");
    bool deleted = delete_work && delete_work(env, job->work) == napi_ok;
    clipboard_free(job->data);
    clipboard_free(job);
    if (!settled) fail(env, "Could not settle clipboard promise");
    else if (!deleted) fail(env, "Could not delete clipboard work");
}

static inline napi_value queue_clipboard(napi_env env, napi_callback_info info, clipboard_operation operation) {
    napi_create_async_work_fn create_work;
    PI_LOAD_SYMBOL(create_work, "napi_create_async_work");
    napi_async_work_fn queue_work;
    PI_LOAD_SYMBOL(queue_work, "napi_queue_async_work");
    napi_async_work_fn delete_work;
    PI_LOAD_SYMBOL(delete_work, "napi_delete_async_work");
    napi_create_promise_fn create_promise;
    PI_LOAD_SYMBOL(create_promise, "napi_create_promise");
    napi_create_string_utf8_fn create_string;
    PI_LOAD_SYMBOL(create_string, "napi_create_string_utf8");
    if (!create_work || !queue_work || !delete_work || !create_promise || !create_string) {
        return fail(env, "Async clipboard API unavailable");
    }
    clipboard_job* job = clipboard_alloc(sizeof(*job));
    if (!job) return fail(env, "Out of memory");
    job->operation = operation;
#ifdef PI_CLIPBOARD_WRITE
    if (operation == CLIPBOARD_WRITE) {
        napi_get_cb_info_fn get_info;
        PI_LOAD_SYMBOL(get_info, "napi_get_cb_info");
#ifdef _WIN32
        napi_get_value_string_utf16_fn get_string;
        PI_LOAD_SYMBOL(get_string, "napi_get_value_string_utf16");
        size_t unit_size = sizeof(uint16_t);
#else
        napi_get_value_string_utf8_fn get_string;
        PI_LOAD_SYMBOL(get_string, "napi_get_value_string_utf8");
        size_t unit_size = 1;
#endif
        size_t argc = 1;
        napi_value argument = nullptr;
        if (!get_info || !get_string || get_info(env, info, &argc, &argument, nullptr, nullptr) != napi_ok || argc == 0 ||
            get_string(env, argument, nullptr, 0, &job->length) != napi_ok) {
            clipboard_free(job);
            return fail(env, "setText requires a string");
        }
        size_t capacity, bytes;
        if (ckd_add(&capacity, job->length, 1u) || ckd_mul(&bytes, capacity, unit_size)) {
            clipboard_free(job);
            return fail(env, "Clipboard text is too large");
        }
        job->data = clipboard_alloc(bytes);
        if (!job->data || get_string(env, argument, job->data, capacity, &job->length) != napi_ok) {
            clipboard_free(job->data);
            clipboard_free(job);
            return fail(env, "Could not read clipboard text");
        }
    }
#else
    (void)info;
#endif
    napi_value name = nullptr;
    napi_value promise = nullptr;
    if (create_string(env, "pi.clipboard", NAPI_AUTO_LENGTH, &name) != napi_ok ||
        create_work(env, nullptr, name, execute_clipboard_work, complete_clipboard_work, job, &job->work) != napi_ok ||
        create_promise(env, &job->deferred, &promise) != napi_ok || queue_work(env, job->work) != napi_ok) {
        if (job->work) delete_work(env, job->work);
        clipboard_free(job->data);
        clipboard_free(job);
        return fail(env, "Could not queue clipboard operation");
    }
    return promise;
}

static inline napi_value PI_NAPI_CALL get_clipboard_text(napi_env env, napi_callback_info info) {
    return queue_clipboard(env, info, CLIPBOARD_TEXT);
}

static inline napi_value PI_NAPI_CALL get_clipboard_image(napi_env env, napi_callback_info info) {
    return queue_clipboard(env, info, CLIPBOARD_IMAGE);
}

#ifdef PI_CLIPBOARD_WRITE
static inline napi_value PI_NAPI_CALL set_clipboard_text(napi_env env, napi_callback_info info) {
    return queue_clipboard(env, info, CLIPBOARD_WRITE);
}
#endif

#endif
