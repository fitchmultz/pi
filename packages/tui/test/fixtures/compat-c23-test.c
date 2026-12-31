#include "../../native/compat_c23.h"
#include <limits.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#define CHECK(expr) do { \
    if (!(expr)) { \
        fprintf(stderr, "compat_c23 check failed: %s\n", #expr); \
        abort(); \
    } \
} while (false)

#ifdef COMPAT_C23_FORCE_FALLBACK
static_assert(COMPAT_C23_USE_MEMSET_EXPLICIT == 0);
static_assert(COMPAT_C23_USE_EXPLICIT_BZERO == 0);
static_assert(COMPAT_C23_USE_FREE_ALIGNED_SIZED == 0);
#endif

int main(void) {
    size_t sz = 0u;
    CHECK(!ckd_add(&sz, (size_t)10u, (size_t)20u) && sz == 30u);
    CHECK(ckd_add(&sz, SIZE_MAX, (size_t)1u));
    CHECK(!compat_ckd_sub(&sz, (size_t)30u, (size_t)10u) && sz == 20u);
    CHECK(compat_ckd_sub(&sz, (size_t)0u, (size_t)1u));
    CHECK(!ckd_mul(&sz, (size_t)6u, (size_t)7u) && sz == 42u);
    CHECK(ckd_mul(&sz, SIZE_MAX, (size_t)2u));

    int si = 0;
    CHECK(!ckd_add(&si, 10, 20) && si == 30);
    CHECK(ckd_add(&si, INT_MAX, 1));
    CHECK(!ckd_sub(&si, 30, 10) && si == 20);
    CHECK(ckd_sub(&si, INT_MIN, 1));
    CHECK(!compat_ckd_mul(&si, 6, 7) && si == 42);
    CHECK(compat_ckd_mul(&si, INT_MAX, 2));

    CHECK(compat_leading_zeros((unsigned char)0u) == (unsigned int)UCHAR_WIDTH);
    CHECK(compat_leading_zeros((unsigned char)1u) == (unsigned int)(UCHAR_WIDTH - 1));
    CHECK(compat_leading_zeros((unsigned short)0u) == (unsigned int)USHRT_WIDTH);
    CHECK(compat_leading_zeros((unsigned short)1u) == (unsigned int)(USHRT_WIDTH - 1));
    CHECK(compat_leading_zeros(0u) == (unsigned int)UINT_WIDTH);
    CHECK(compat_leading_zeros(1u) == (unsigned int)(UINT_WIDTH - 1));
    CHECK(compat_leading_zeros(0ul) == (unsigned int)ULONG_WIDTH);
    CHECK(compat_leading_zeros(1ul) == (unsigned int)(ULONG_WIDTH - 1));
    CHECK(compat_leading_zeros(0ull) == (unsigned int)ULLONG_WIDTH);
    CHECK(compat_leading_zeros(1ull) == (unsigned int)(ULLONG_WIDTH - 1));

    unsigned char secret[16] = {1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16};
    compat_c23_wipe(nullptr, 0u);
    compat_c23_wipe(secret, 0u);
    CHECK(secret[0] == 1);
    compat_c23_wipe(secret, sizeof(secret));
    for (size_t i = 0u; i < sizeof(secret); i++) {
        CHECK(secret[i] == 0);
    }

    compat_c23_free_aligned(nullptr, 16u, 64u);
    unsigned char* aligned = aligned_alloc(16u, 64u);
    CHECK(aligned != nullptr);
    aligned[0] = 42;
    CHECK(aligned[0] == 42);
    compat_c23_free_aligned(aligned, 16u, 64u);

    CHECK(compat_c23_round_up_asan_granule(0u) == 0u);
    CHECK(compat_c23_round_up_asan_granule(1u) == 8u);
    CHECK(compat_c23_round_up_asan_granule(8u) == 8u);
    CHECK(compat_c23_round_up_asan_granule(9u) == 16u);
    CHECK(compat_c23_round_up_asan_granule(SIZE_MAX) == 0u);

    alignas(8) unsigned char region[16] = {};
    compat_c23_poison_region(nullptr, 0u);
    compat_c23_unpoison_region(nullptr, 0u);
    compat_c23_poison_region(region, sizeof(region));
#ifdef PI_TEST_ASAN
    static_assert(COMPAT_C23_HAS_ASAN);
    CHECK(__asan_address_is_poisoned(region));
    CHECK(__asan_address_is_poisoned(region + sizeof(region) - 1));
#endif
    compat_c23_unpoison_region(region, sizeof(region));
#ifdef PI_TEST_ASAN
    CHECK(__asan_region_is_poisoned(region, sizeof(region)) == nullptr);
#endif
    region[0] = 7;
    CHECK(region[0] == 7);
    return 0;
}
