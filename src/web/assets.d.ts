/** Files Bun puts in the compiled binary: an import attribute says how each one arrives. */
declare module '*.woff2' {
  /** The file's path, readable with `Bun.file` in the source tree and in the binary. */
  const path: string;
  export default path;
}
declare module '*.svg' {
  /** The file's contents. */
  const markup: string;
  export default markup;
}
declare module '*.css' {
  /** The file's contents. */
  const styles: string;
  export default styles;
}
