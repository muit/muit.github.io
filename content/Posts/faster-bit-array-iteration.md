---
title: Faster bit array iteration
date: 2026-12-03
draft: false
series:
- bit-array
- performance
- pipe
---

As part of my library [Pipe](https://github.com/piperift/pipe) I have "**BitArrays**". Just like `std::vector<bool>` does, instead of storing each boolean value as bool (1 byte), they store it as one bit making them incredibly space efficient. That makes them perfect for masks for example, but iterating them is no longer trivial since accessing that bit takes some extra effort.

While working on improving Pipe's ECS I saw this and though... how fast can I make it?
It is a fun challenge! (Just like it is also a great distraction from what I should actually be doing.)

# How to benchmark it

So I measured it. Each benchmark runs a million entries, with progressive density from 0 to 100% (meaning N% of the bits are set to true randomly). Also, callbacks are prevented from being optimized or vectorized by the compiler to make it more fair.

I first ran benchmarks this way for `BitArray::FindNext`, `std::vector<bool>` and `TArray<bool>` (to compare performance against 1byte per bool):

![Assets/Img/bitarray-iteration-vs-byte-arrays.png](Assets/Img/bitarray-iteration-vs-byte-arrays.png)

We can already see that **we can do better**. `std::vector<bool>` is also not doing a bad job at all, even though from what I saw its iterator works in a fairly similar way. We can also see how the less predictable it gets (more random) the slower it is in all three of them.

# Before

Usually we iterate all elements of arrays, but in a bit array you often only care about true or false bits.
Thats why BitArray only had one function that found the next true bit from an starting index:

````cpp
i32 BitArray::FindNext(i32 index)
{
    for (i32 i = index + 1; i < size; ++i)
    {
        if (IsTrue(i))
        {
            return i;
        }
    }
    return NO_INDEX;
}
````

This is what the graph above shows as `BitArray` not being very fast.

# Explored Methods

* **Per-bit scan.** Tests every index and branch on the bit.
* **Unreal Engine's `TConstSetBitIterator`.** Skips zero words, then `ctz`.
* **`ctz` loop.** `word &= word - 1`.
* **Shift loop, unrolled `ctz`.**
* **Scalar LUT.** Popcount and cached positions per byte; one lookup per byte.
* **AVX2 widen LUT.** Widen the byte's 8 positions to 8 `u32` lanes and store.
* **AVX-512 compress.** `VPCOMPRESSD` turns a 16-bit mask into indices in one instruction.
* **AVX2 VT table (Lemire), BMI2 `pdep`/`pext`.**
* **Unfiltered visitor.** Every index and its value, not just the matches: expand the word to 64 `0/1` bytes and walk them.

![Assets/Img/bitarray-iteration-methods.png](Assets/Img/bitarray-iteration-methods.png)

Seeing this graph my conclusion was that **LUT** (both scalar and SIMD) was a good start and scaled well in multiple scenarios, so I started with that.

# Optimizations

### FindNext to ForEach

With `FindNext` every call re-ran the range setup and rescanned words from the last index, so "find the next set bit", including finding the tail, happened once per visited bit. `ForEach` walks the words once, finds the tail once, and keeps the iteration state alive:

````cpp
array.ForEach([&](i32 index, bool value) { ... });
array.ForEachTrue([&](i32 index) { ... });
array.ForEachFalse([&](i32 index) { ... });
````

`ForEachTrue` and `ForEachFalse` are faster versions of `ForEach` because they are branch-less. You would use them if you dont need true or false bits.

 > [!TIP]
 > We can actually see the effect `FindNext` had over a normal iteration of bits from start to finish by comparing both graphs red lines.

### Word masks instead of per-bit checks

The visitor no longer checks one bit at a time. It gathers all value bits (32) at once:

````cpp
if (word == 0)   { continue; }          // 32 bits skipped
if (word == ~0u) { emit 32 indices; }   // 32 bits visited
else // 32 bits extracted and trues visited.
{
    decode 4 bytes;
    emit true indices;
}
````

* Empty words are ignored, instantly skipping 32 values.
* Full words are sent directly, visiting all indices branch-free.
* Mixed words reach the decoder which extracts indices for the entire word once and then visits all of them.

There is **no per-bit branch** and no per-bit function call.
`ForEachFalse` also exists with the same code, just inverted.

### Wider words

The old array used `u32` words. Moving to `u64` halves the word-loop iterations and lets decoders work with 64 bits. The `chunk == 0` and `chunk == ~0ull` fast paths skip twice as much per branch, and it makes further optimizations possible.

### Tail once, not per word

The tail, meaning the last word of which not all bits are used, is only checked once after all the previous words are done, simplifying the word loop.

## Unfiltered Unpack (`ForEach`)

When we don't care about what the value is, we want to expand every bit in the word to become one byte.
So **u64** (64 bit unsigned integer) becomes **bool\[64\]** (64 booleans). This way we can reuse the boolean buffer and iterate it for every word.

````cpp
/** Three-step scalar bit spread, one byte at a time. */
inline void UnpackU64Fallback(u64 chunk, u8* out)
{
    for (i32 byteIndex = 0; byteIndex < 8; ++byteIndex)
    {
        u64 spread = (chunk >> (byteIndex * 8)) & 0xFFull;
        spread     = (spread | (spread << 28)) & 0x0000000F0000000Full;
        spread     = (spread | (spread << 14)) & 0x0003000300030003ull;
        spread     = (spread | (spread << 7)) & 0x0101010101010101ull;
        memcpy(out + byteIndex * 8, &spread, sizeof(spread));
    }
}
````

 > 
 > \[!note\]- This is a three-step SWAR spread
 > In isolation it is 1.8x slower than using the LUT table (68 µs vs 39 µs), but in the real loop it is 32% faster (327µs vs 483µs at 80%), because the loop already issues 64 byte loads per word for the callbacks and the table added eight more loads per word. Trading L1 traffic for ALU work won.

### Unpack with SIMD

We can make this slightly faster with AVX2:

````cpp
#if P_SIMD_X64_AVX2_NATIVE
/** One broadcast, then each pshufb spreads four bytes into 32. */
P_SIMD_X64_AVX2_TARGET inline void UnpackU64AVX2(u64 chunk, u8* out)
{
    constexpr __m256i lowIndices  = {i64(0), i64(0x0101010101010101), i64(0x0202020202020202), i64(0x0303030303030303)};
    constexpr __m256i highIndices = {i64(0x0404040404040404), i64(0x0505050505050505), i64(0x0606060606060606), i64(0x0707070707070707)};
    constexpr __m256i bitMasks    = {i64(0x8040201008040201), i64(0x8040201008040201), i64(0x8040201008040201), i64(0x8040201008040201)};
    const __m256i ones = _mm256_set1_epi8(1);
    const __m256i bytes = _mm256_set1_epi64x(static_cast<long long>(chunk));
    const __m256i low = _mm256_cmpeq_epi8(_mm256_and_si256(_mm256_shuffle_epi8(bytes, lowIndices), bitMasks), bitMasks);
    const __m256i high = _mm256_cmpeq_epi8(_mm256_and_si256(_mm256_shuffle_epi8(bytes, highIndices), bitMasks), bitMasks);
    _mm256_storeu_si256(reinterpret_cast<__m256i*>(out), _mm256_and_si256(low, ones));
    _mm256_storeu_si256(reinterpret_cast<__m256i*>(out + 32), _mm256_and_si256(high, ones));
}
#endif
````

Or much simpler with AVX512:

````cpp
#if P_SIMD_X64_AVX512_NATIVE
/** Mask -> 64 bytes of 0xFF/0x00 in one instruction. */
P_SIMD_X64_AVX512_TARGET inline void UnpackU64AVX512(u64 chunk, u8* out)
{
    const __m512i expanded = _mm512_movm_epi8(__mmask64(chunk));
    _mm512_storeu_si512(reinterpret_cast<__m512i*>(out), _mm512_and_si512(expanded, _mm512_set1_epi8(1)));
}
#endif
````

Also for ARM, we can use NEON:

````cpp
#if P_SIMD_ARM_NEON_NATIVE
/** Two bytes per compare, one 16-byte store, four steps. */
P_SIMD_ARM_NEON_TARGET inline void UnpackU64NEON(u64 chunk, u8* out)
{
    const uint8x8_t masks      = vcreate_u8(0x8040201008040201ull);
    const uint8x16_t masksPair = vcombine_u8(masks, masks);
    const uint8x16_t one       = vdupq_n_u8(1);
    for (i32 pairIndex = 0; pairIndex < 4; ++pairIndex)
    {
        const u16 pair        = u16(chunk >> (pairIndex * 16));
        const uint8x16_t bits = vcombine_u8(vdup_n_u8(u8(pair)), vdup_n_u8(u8(pair >> 8)));
        vst1q_u8(out + pairIndex * 16, vandq_u8(vtstq_u8(bits, masksPair), one));
    }
}
#endif
````

 > 
 > \[!info\]- NEON not Benchmarked
 > I didn't test performance on ARM. It may not be faster than the scalar version.

## Filtered Decoder (`ForEachTrue/False`)

For matches the decoder reads the eight positions of each byte from a 2 KB LUT, adds the byte offset, widens them to `u32`, adds the word base, and stores.

````cpp
/** Word-relative byte positions; an 8-byte store compacts them. */
inline i32 DecodeChunkPacked(u64 chunk, u8* out)
{
    i32 written = 0;
    for (i32 byteIndex = 0; byteIndex < 8; ++byteIndex)
    {
        const u32 byte   = u32(chunk >> (byteIndex * 8)) & 0xFFu;
        const u64 packed = byteLUT.positions[byte] + byteOffsets[byteIndex];
        memcpy(out + written, &packed, sizeof(packed));
        written += CountBits(byte);
    }
    return written;
}
````

### Decode with SIMD

AVX2 decode function:

````cpp
#if P_SIMD_X64_AVX2_NATIVE
P_SIMD_X64_AVX2_TARGET inline i32 DecodeChunkAVX2(u64 chunk, i32 base, i32* out)
{
    const __m256i baseVec = _mm256_set1_epi32(base);
    i32 written           = 0;
    for (i32 byteIndex = 0; byteIndex < 8; ++byteIndex)
    {
        const u32 byte = u32(chunk >> (byteIndex * 8)) & 0xFFu;
        const __m128i packed =
            _mm_cvtsi64_si128(static_cast<long long>(byteLUT.positions[byte]));
        const __m256i expanded = _mm256_add_epi32(
            _mm256_add_epi32(_mm256_cvtepu8_epi32(packed), baseVec),
            _mm256_set1_epi32(byteIndex * 8));
        _mm256_storeu_si256(reinterpret_cast<__m256i*>(out + written), expanded);
        written += CountBits(byte);
    }
    return written;
}
#endif
````

AVX-512 does the same with `VPCOMPRESSD`: a 16-bit mask and a vector of 16 values become `popcount(mask)` packed indices, four times per word.

````cpp
#if P_SIMD_X64_AVX512_NATIVE
P_SIMD_X64_AVX512_TARGET inline i32 DecodeChunkAVX512(u64 chunk, i32 base, i32* out)
{
    const __m512i lanes = _mm512_set_epi32(15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0);
    const __m512i baseVec = _mm512_set1_epi32(base);
    i32 written           = 0;
    for (i32 quarter = 0; quarter < 4; ++quarter)
    {
        const u32 bits = u32(chunk >> (quarter * 16)) & 0xFFFFu;
        if (bits != 0)
        {
            const __m512i indices = _mm512_add_epi32(lanes, _mm512_set1_epi32(quarter * 16));
            const __m512i packed = _mm512_maskz_compress_epi32(__mmask16(bits), _mm512_add_epi32(indices, baseVec));
            _mm512_storeu_si512(reinterpret_cast<__m512i*>(out + written), packed);
            written += CountBits(bits);
        }
    }
    return written;
}
#endif
````

### Decoder micro-optimizations

At 80% density:

|step|ns|
|----|-:|
|per-word `HasCPUFeature` + count LUT|224,200|
|feature check once|215,900|
|`popcnt` instead of count LUT|185,600|
|pre-offset LUT + hoisted base vector|179,100|
|tail peel|~168,000|

* Hoisting the check removes a branch and an inlining barrier from the loop.
* `written += CountBits(byte)` replaces an L1 load with one instruction; the biggest single win.
* Folding `byteIndex * 8` into the table removes a `vmovd` + `vpbroadcastd` per byte.
* Peeling the tail removes the last-word check.

The 16 KB pre-offset table was later dropped: the 2 KB table plus one `vpaddd` per byte measures the same in the visitor and saves 14 KB.

## Alignment

The unfiltered buffer is `bool bits[64]` and must be `alignas(64)`. The unpack writes it with two 32-byte stores; if the buffer starts at 16 or 48 mod 64, the second store crosses a cache line and the byte reads that follow cannot forward from it. Same code, different stack slot:

|unpack|`alignas(16)`|`alignas(64)`|
|------|------------:|------------:|
|2×32-byte stores|486 µs|304 µs|
|`VPSHUFB`, 2×32-byte stores|288 µs|295 µs|

The filtered `decoded[64]` is different: it is written at `out + written`, a data-dependent offset, so base alignment cannot help (295.2 vs 293.9 µs).

## What did not work

* **Targeting the whole visitor.** A `target("avx2")` visitor cannot inline into a baseline caller, so the callback loop is outlined and the captures stop being registers: 213 µs to 1,568 µs for a store callback.
* **Relative or `u16` positions.** Fewer bytes to move, more work in the consumer: 3–12% slower.
* **SSE2 for the packed path.** Packed stores 8 bytes per byte, SSE2 stores 32: 15–35% slower.
* **A 16-bit LUT.** 1 MB table, 2.5x slower from cache misses.
* **`PDEP` or `VPSLLVD` + packs for the unpack.** 19% and 2.6x slower than `VPSHUFB`.
* **GFNI.** Its byte-affine transform cannot spread one bit across eight bytes.

# Conclusion

![ForEach and the alternatives](Assets/Img/bitarray-foreach-containers.png)

`ForEach` hands out every value, so it is flat: 64 callbacks per word whatever the density. `ForEach + if` adds the branch back in the callback and that is the expensive part, peaking at 2.9 ms around 50% where it mispredicts half the time. `ForEachTrue` filters before the callback and stays at 282 µs at 50%. `ForEachFalse` is its mirror.

At 80% they are 4.6x and 10.4x faster than `std::vector<bool>`.

## Does SIMD help in the end?

Yes, but not always.

![ForEach across decoders](Assets/Img/bitarray-foreach-simd.png)

For `ForEach` the decoder is a small part of the cost, so SIMD does not change much. 520 µs scalar, 446 µs with AVX2 and 437 µs with AVX-512 at 80%. Unpack(scalar) inlines itself while SIMD doesn't, so its benefits are lost by the function call.

![Filtered visitors across decoders](Assets/Img/bitarray-filtered-simd.png)

`ForEachTrue/False` is decoder-bound, so SIMD does improve it: For example, at 80%, 381µs scalar to 294µs AVX2 or 303µs AVX-512. On this CPU `VPCOMPRESSD` is on par with the AVX2 widen, so AVX512 implementation may not be worth it.

## Final Results

|Method / Density|100%|80%|60%|40%|20%|0%|
|----------------|---:|--:|--:|--:|--:|-:|
|**BitArray (original)**|1.00x|1.00x|1.00x|1.00x|1.00x|1.00x|
|**TArray\<bool\>**<br>*(1 byte per bool)*|7.90x|2.16x|1.75x|1.74x|2.23x|6.57x|
|**std::vector\<bool\>**|1.78x|1.52x|1.43x|1.37x|1.36x|1.54x|
|**per-bit**|3.99x|1.83x|1.51x|1.49x|1.78x|3.51x|
|**ForEach (None)**|28.09x|5.56x|8.39x|8.26x|5.49x|25.95x|
|**ForEach (AVX2)**|28.72x|7.31x|10.51x|10.74x|7.08x|26.24x|
|**ForEachTrue (None)**|28.77x|6.67x|11.32x|13.41x|10.97x|449.11x|
|**ForEachTrue (AVX2)**|30.50x|9.23x|16.01x|**18.95x**|**16.36x**|**450.80x**|
|**ForEachFalse (None)**|**260.13x**|9.74x|13.53x|10.51x|5.74x|25.02x|
|**ForEachFalse (AVX2)**|259.54x|**16.59x**|**18.90x**|15.45x|8.86x|25.13x|

At every mixed density the visitors are **6-20x** faster than the API they replace, **~30x** when everything is set, and **~400x** when there is nothing to visit.
A *byte-per-value* array stays at **1.7-2.1x**, so the win comes from walking the words once and skipping what you don't need, not from packing bits.

Consider having a look at [Pipe](https://github.com/piperift/pipe).
It would be incredibly helpful to get your ideas, feedback and/or contributions!

Source code at [PipeContainers.h](https://github.com/PipeRift/pipe/blob/main/Include/PipeContainers.h|PipeContainers.h).

## FAQ

### What about std::bitset?

`std::bitset` doesn't have an standard way to be iterated, so one approach is to iterate indices and check just like we did with `BitArray` before:

````cpp
for (size_t i = 0; i < bitSet.size(); ++i)
{
    if (bitSet.test(i))
    {
        ...
    }
}
````

As such, the results are just slightly over std::vector\<bool\> and far from the optimized iteration from this post:

|Method \ Density|100%|80%|60%|40%|20%|0%|
|----------------|----|---|---|---|---|--|
|**std::bitset**|**2.6x**|**1.8x**|**1.5x**|**1.4x**|**1.9x**|**3.2x**|
|std::vector\<bool\>|1.5x|1.5x|1.4x|1.3x|1.5x|1.6x|
|TArray\<bool\><br>*(1 byte per bool)*|7.1x|2.1x|1.7x|1.8x|2.5x|6.5x|
|BitArray::ForEach|27.6x|**9.0x**|13.8x|13.8x|9.1x|27.1x|
|BitArray::ForEachTrue|**28.3x**|8.4x|**16.0x**|**19.7x**|**13.8x**|**450.7x**|
