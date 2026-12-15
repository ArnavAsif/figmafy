declare module 'virtual:figmafy-outlines' {
  const faces: Record<number, Record<string, { path: string; advance: number }>>;
  export default faces;
}
