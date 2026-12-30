#ifndef PI_NAPI_H
#define PI_NAPI_H

// Resolve the small N-API surface we use from Node or Bun, without Node headers
// or a link-time dependency on a particular runtime.
#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#ifdef _WIN32
#include <windows.h>
#if !defined(__STDC_VERSION__) || __STDC_VERSION__ < 202311L
// The Windows-only build still uses C11.
#define nullptr NULL
#endif
#define PI_NAPI_CALL __cdecl
#define PI_NAPI_EXPORT __declspec(dllexport)
#else
#include <dlfcn.h>
#define PI_NAPI_CALL
#define PI_NAPI_EXPORT __attribute__((visibility("default")))
#endif

#define NAPI_AUTO_LENGTH ((size_t)-1)

typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
typedef struct napi_callback_info__* napi_callback_info;
typedef struct napi_async_work__* napi_async_work;
typedef struct napi_deferred__* napi_deferred;

PI_NAPI_EXPORT napi_value PI_NAPI_CALL napi_register_module_v1(napi_env env, napi_value exports);

// Match Node's js_native_api_types.h, including the enum type in callback signatures.
typedef enum {
    napi_ok = 0,
    napi_invalid_arg,
    napi_object_expected,
    napi_string_expected,
    napi_name_expected,
    napi_function_expected,
    napi_number_expected,
    napi_boolean_expected,
    napi_array_expected,
    napi_generic_failure,
    napi_pending_exception,
    napi_cancelled,
    napi_escape_called_twice,
    napi_handle_scope_mismatch,
    napi_callback_scope_mismatch,
    napi_queue_full,
    napi_closing,
    napi_bigint_expected,
    napi_date_expected,
    napi_arraybuffer_expected,
    napi_detachable_arraybuffer_expected,
    napi_would_deadlock,  // unused
    napi_no_external_buffers_allowed,
    napi_cannot_run_js,
} napi_status;

typedef void (PI_NAPI_CALL *napi_async_execute_callback)(napi_env, void*);
typedef void (PI_NAPI_CALL *napi_async_complete_callback)(napi_env, napi_status, void*);
typedef napi_status (PI_NAPI_CALL *napi_create_async_work_fn)(napi_env, napi_value, napi_value, napi_async_execute_callback, napi_async_complete_callback, void*, napi_async_work*);
typedef napi_status (PI_NAPI_CALL *napi_create_array_fn)(napi_env, napi_value*);
typedef napi_status (PI_NAPI_CALL *napi_async_work_fn)(napi_env, napi_async_work);
typedef napi_status (PI_NAPI_CALL *napi_create_promise_fn)(napi_env, napi_deferred*, napi_value*);
typedef napi_status (PI_NAPI_CALL *napi_settle_deferred_fn)(napi_env, napi_deferred, napi_value);
typedef napi_status (PI_NAPI_CALL *napi_create_error_fn)(napi_env, napi_value, napi_value, napi_value*);
typedef napi_value (PI_NAPI_CALL *napi_callback)(napi_env, napi_callback_info);
typedef napi_status (PI_NAPI_CALL *napi_create_buffer_copy_fn)(napi_env, size_t, const void*, void**, napi_value*);
typedef napi_status (PI_NAPI_CALL *napi_create_function_fn)(napi_env, const char*, size_t, napi_callback, void*, napi_value*);
typedef napi_status (PI_NAPI_CALL *napi_create_string_utf8_fn)(napi_env, const char*, size_t, napi_value*);
typedef napi_status (PI_NAPI_CALL *napi_create_string_utf16_fn)(napi_env, const uint16_t*, size_t, napi_value*);
typedef napi_status (PI_NAPI_CALL *napi_get_boolean_fn)(napi_env, bool, napi_value*);
typedef napi_status (PI_NAPI_CALL *napi_get_cb_info_fn)(napi_env, napi_callback_info, size_t*, napi_value*, napi_value*, void**);
typedef napi_status (PI_NAPI_CALL *napi_get_value_fn)(napi_env, napi_value*);
typedef napi_status (PI_NAPI_CALL *napi_get_value_string_utf8_fn)(napi_env, napi_value, char*, size_t, size_t*);
typedef napi_status (PI_NAPI_CALL *napi_get_value_string_utf16_fn)(napi_env, napi_value, uint16_t*, size_t, size_t*);
typedef napi_status (PI_NAPI_CALL *napi_set_named_property_fn)(napi_env, napi_value, const char*, napi_value);
typedef napi_status (PI_NAPI_CALL *napi_set_element_fn)(napi_env, napi_value, uint32_t, napi_value);
typedef napi_status (PI_NAPI_CALL *napi_throw_error_fn)(napi_env, const char*, const char*);

#ifdef _WIN32
typedef FARPROC pi_symbol;

static inline pi_symbol node_symbol(const char* name) {
    HMODULE module = GetModuleHandleA(nullptr);
    pi_symbol proc = module ? GetProcAddress(module, name) : nullptr;
    if (proc) return proc;
    module = GetModuleHandleA("node.dll");
    return module ? GetProcAddress(module, name) : nullptr;
}
#else
typedef void* pi_symbol;

static inline pi_symbol node_symbol(const char* name) {
    return dlsym(RTLD_DEFAULT, name);
}
#endif

// POSIX dlsym returns a function address as void*. Copy its representation
// without a non-standard function-pointer cast or aliasing through void**.
static inline void load_symbol(void* target, const char* name) {
    pi_symbol symbol = node_symbol(name);
#if defined(_WIN32) && defined(__GNUC__)
    // MinGW builds with -fno-builtin and without a C runtime.
    __builtin_memcpy(target, &symbol, sizeof(symbol));
#else
    memcpy(target, &symbol, sizeof(symbol));
#endif
}

#define PI_LOAD_SYMBOL(target, name) do { \
    static_assert(sizeof(target) == sizeof(pi_symbol), "Incompatible symbol representation"); \
    load_symbol(&(target), (name)); \
} while (false)

static inline napi_value undefined_value(napi_env env) {
    napi_get_value_fn get_value;
    PI_LOAD_SYMBOL(get_value, "napi_get_undefined");
    napi_value result;
    return get_value && get_value(env, &result) == napi_ok ? result : nullptr;
}

static inline napi_value null_value(napi_env env) {
    napi_get_value_fn get_value;
    PI_LOAD_SYMBOL(get_value, "napi_get_null");
    napi_value result;
    return get_value && get_value(env, &result) == napi_ok ? result : nullptr;
}

static inline napi_value fail(napi_env env, const char* message) {
    napi_throw_error_fn napi_throw_error;
    PI_LOAD_SYMBOL(napi_throw_error, "napi_throw_error");
    if (napi_throw_error) napi_throw_error(env, nullptr, message);
    return undefined_value(env);
}

static inline bool set_function_export(napi_env env, napi_value exports, const char* name, napi_callback callback) {
    napi_create_function_fn create_function;
    napi_set_named_property_fn set_property;
    PI_LOAD_SYMBOL(create_function, "napi_create_function");
    PI_LOAD_SYMBOL(set_property, "napi_set_named_property");
    napi_value fn;
    napi_status status = create_function && set_property
        ? create_function(env, name, NAPI_AUTO_LENGTH, callback, nullptr, &fn)
        : napi_generic_failure;
    if (status == napi_ok) status = set_property(env, exports, name, fn);
    if (status == napi_ok) return true;
    if (status != napi_pending_exception) fail(env, "Could not export native function");
    return false;
}

#endif
