---
title: Making your own string
date: 2026-08-31
draft: true
series:
- strings
- memory
- pipe
tags:
- AI/Generated
---

For many years, I have used a wrapper over C++'s `std::string` in my codebase and that was enough.

Creating my own implementation wasn't really worth my time (aside from experimentation which is always fun), but frustration caused by linking errors when distributing binaries to different standard libraries and their lack of support for memory arenas made me reconsider it.

Strings are obviously an essential part of any language, and as such, I use them everywhere: Entity names, file paths, reflection, serialization...  So it is a task to be taken seriously.

This post is about how I implemented strings in my library [Pipe](https://github.com/PipeRift/pipe). If you read [Making your own array](making-your-own-array.md) this is a similar ride.

## Why a custom string?

* **Compatibility**, first and foremost. [Pipe](https://github.com/PipeRift/pipe) is a foundation library: It should provide unchanging functionality across many platforms and build environments. Its binaries are used in many projects that don't always share a compiler, let alone a standard library.
  
  A `std::string` does not match this, because not all is defined in the standard. Data layout, allocation strategies and even its behavior often doesn't match across libraries. This means a binary built with clang/libc++ wont be compatible in a project using MSVC.
  
  If [Pipe](https://github.com/PipeRift/pipe)'s string is defined in the library itself it is one header, one layout, and it only changes when Pipe does. Our code doesn't depend on external code, so every binary that includes the header agrees on every byte.

* **Memory control**. Where and how a string allocates should be controllable and explicit by using Arenas and Inline storage.

* **String views:** While I don't have plans for a custom string view (string problems don't apply to them), Strings should fully support string views in their API, and be constexpr

* **Arenas, fully supported.** Every long string allocates where you point it, and remembers where that is.

* Memory management without templated allocators — the mechanism the array post already sent to the shadow realm.

And, as established last time: **it's fun to do your own stuff sometimes.**

The requirements list is shorter this round, because the array post already did the heavy lifting:

* Short strings never allocate. Names, keys and ids — most strings — should live inside the object.
* Long strings allocate on an arena, and remember which one.
* `c_str()` is never null, always terminated, always ready for a C API.
* The API mirrors `std::basic_string` closely enough that migrating call sites is mechanical work, not archaeology.
* The implementation must be readable in one sitting.

## The design: one invariant

Here is the entire data layout of [Pipe](https://github.com/PipeRift/pipe)'s string:

````cpp
template<typename CharType, u32 InlineCapacity = 24 / sizeof(CharType)>
struct TString
{
	/** Contains [chars..., '\0']. Size() is always Len() + 1 */
	TArray<CharType, InlineCapacity> chars;
};
````

Everything else is API. The type is the inline-capable array from the last post (the one you met as *InlineArray* — it has since dropped the costume and answers to `TArray`) wearing a string costume, plus a single promise: **the internal array always ends with a null terminator.** Length is always `Size() - 1`, even on a freshly constructed, empty string, which holds exactly one byte — the terminator.

That promise buys more than it costs:

* `c_str()` is a pointer return. No branches, no lazy initialization, never null.
* `data()` can go straight into any C API at any moment.
* `operator[]` accepts `pos <= size()`, so reading the terminator is legal. The test suite checks it. On purpose.

The cost is paid in every mutating function, which must rewrite the terminator or the class quietly becomes a bomb with a fuse made of undefined behavior:

````cpp
void push_back(CharType ch)
{
	EnsureInit();
	const i32 len = Len();
	chars.AddUninitialized(1);
	Buf()[len]     = ch;
	Buf()[len + 1] = CharType{};
}
````

`clear()` resizes to one element and writes the terminator. `pop_back()` removes the last character and rewrites it. `reserve(n)` reserves `n + 1`, and `capacity()` reports it back minus one, because one of those bytes is housekeeping and the count should describe characters.

And the free part — **small string optimization**. The array post built inline memory into the array, so the string gets SSO by turning a dial. The default `InlineCapacity` is 24 bytes worth of characters, which means "Kiwi" lives entirely inside the object and never meets the allocator. The tests pin the behavior: a default `TString<char>` has capacity between 15 and 32, and outgrowing it is the only moment a heap allocation happens.

## The string that eats itself

Every mutating function that takes a `const CharType*` shares one nightmare: the pointer might point into the buffer being mutated.

````cpp
String v{longText};    // 33 characters: heap allocation
v.append(v.c_str());   // the string eats its own tail
````

`append` grows the buffer first; `v.c_str()` — which pointed into that buffer — is left dangling mid-operation, and copying from it afterwards reads freed memory. `insert` and `replace` are worse, because their internal moves and copies overlap by design.

Standard library implementations handle this with careful copy-before-grow sequencing. I went for something blunter and easier to audit: a gatekeeper at every entry point.

````cpp
TArray<CharType, 0> ResolveAliased(const CharType*& str, i32 count)
{
	TArray<CharType, 0> temp;
	if (count > 0 && str && chars.Size() > 0
	    && str >= Buf() && str < Buf() + chars.Size())
	{
		temp.arena = chars.arena;   // snapshot on the same arena
		temp.AddUninitialized(count);
		traits_type::copy(temp.Data(), str, count);
		str = temp.Data();          // source now points at a private copy
	}
	return temp;
}
````

If the source range lives inside this string's buffer, snapshot it first and reseat the pointer. The returned array keeps the snapshot alive until the operation has consumed it. With that gate in place, "what if the user does something cursed" stops being a hypothetical and becomes a test category: *append from self*, *insert self substring*, *replace with self*, *self-assign substring* — all against a string long enough to force reallocation. The ouroboros tests. They pass.

## Comparisons get a free lunch

The three-way comparison hides a small trick:

````cpp
friend auto operator<=>(const TString& a, const TString& b)
{
	const i32 result =
	    traits_type::compare(a.Buf(), b.Buf(), Min(a.Len(), b.Len()) + 1);
	if (result != 0) [[likely]]
		return result <=> 0;
	return a.Len() <=> b.Len();
}
````

The `+ 1` compares one byte past the shorter string's last character — its terminator. That single byte does three jobs:

* Strings differing within the shared length: the compare already answered.
* One string a prefix of the other: the shorter string's terminator (zero) loses against the longer one's next real character, so `"Kiwi" < "KiwiApple"` falls out of the byte comparison with no length logic at all.
* Identical contents, equal lengths: both terminators match, the result is zero, and the length tiebreak settles it.

The null terminator — usually a liability — picks up one shift as a sentinel.

## Small things worth stealing

* **Views everywhere.** `TStringView` is an alias of `std::basic_string_view`, the one std type I kept: it's two pointers, there is nothing to rebel against. `find`, `compare`, `starts_with` and the whole `find_first_of` family delegate to it instead of re-implementing search over raw buffers.
* **nullptr is banned at compile time.** `TString(std::nullptr_t) = delete;` — the classic crash of constructing from a null pointer becomes a build error. Same for assignment.
* **Any view-like type is accepted**, through a `requires` clause that takes anything convertible to the view but *not* convertible to `const CharType*`, so the pointer overloads never collide. There is even a comment in the code explaining that `insert(0, 3, '=')` was ambiguous until integral first parameters were excluded. Debugging that taught me things I refuse to type here.
* **Concatenation without copies.** Rvalue overloads of `operator+` mean `a + " " + b + '!'` reuses each temporary instead of materializing four strings.
* **std integration.** Specializations of `std::formatter` and `std::hash` make `Format("{}-{}", name, 5)` and hash-based containers work out of the box.
* **i32 lengths.** Array sizes are 32-bit, so `max_size()` is `INT32_MAX - 1`: two gigabytes of characters per string. The assert reads *"String size exceeds max_size"* and I intend never to meet it.

## About that arenas post

Last post I said I should write another one about arenas. I still should. Until then, know that strings plug into them directly:

````cpp
MonoLinearArena arena{Memory::KB * 4};
String v{arena, "This string is long enough to exceed the inline capacity"};
````

Short strings stay inline — the arena is only contacted when a string outgrows its own skin — and the string keeps its arena across assignments and reallocations, so a batch of strings built for reflection data can share one linear arena and enjoy the locality benefits described last time. Moving a string into another arena is a constructor: `String{otherArena, original}`.

## Encoding, briefly

Storage is bytes. In practice the strings are UTF-8, and `Strings::Convert` moves between UTF-8, UTF-16 and UTF-32 through `utf8::unchecked` — the flavor for data you already trust. My favorite test converts `A`, `Ш`, `日` and `𝄞` from UTF-16 to UTF-8 and expects exactly ten bytes: 1, 2, 3 and 4, with the treble clef arriving as a surrogate pair on the way in. There is no normalization, no locales, and no casing beyond a `ToSentenceCase` helper whose test suite includes the string "MisterPotato". A foundation library needs transport and conversion; Unicode containment is somebody else's research paper.

## Final Notes

The full implementation is in **[PipeStrings.h](https://code.piperift.com/Piperift/pipe/src/branch/feature/custom-strings/Include/PipeStrings.h)** on the `feature/custom-strings` branch, next to the library (**[Pipe](https://github.com/PipeRift/pipe)**). The test suite is public too — **[String.spec.cpp](https://code.piperift.com/Piperift/pipe/src/branch/feature/custom-strings/Tests/Core/String.spec.cpp)** — and if you enjoy reading tests written by someone who delights in feeding a string its own tail, start there.

As with arrays: `std::string` is the right answer for most people, most of the time. This one is for my allocator, my arenas, my debugger — and for knowing where every byte lives.

If you spot a mistake, would have designed something differently, or want to argue that 24 bytes of SSO is wasteful (fair), leave a comment. I don't write often, but your encouragement keeps the series alive.

Until next time, Muit.
