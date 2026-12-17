// libheif-js ships typings for its emscripten module (libheif.d.ts) but none
// for the single-file bundle we load; services/heicDecode.ts declares the
// parts it calls.
declare module 'libheif-js/libheif-wasm/libheif-bundle.mjs' {
  const factory: () => unknown
  export default factory
}
