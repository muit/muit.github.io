if (window.Prism && Prism.languages.cpp) {
  Prism.languages.insertBefore("cpp", "keyword", {
    type: {
      pattern: /\b(?:u8|i8|u16|i16|u32|i32|u64|i64|float|double|bool|__m(?:64|128|128i|128d|256|256i|256d|512|512i|512d)|(?:u?int(?:8|16|32|64)x(?:2|4|8|16)|float(?:32|64)x(?:2|4|8))_t)\b/,
      alias: "class-name",
    },
  });

  Prism.highlightAll();
}
