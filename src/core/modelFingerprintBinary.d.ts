declare module '*shared_detector.bin' {
  const data: Uint8Array;
  export default data;
}
declare module '*challenge-browser.js' {
  export function generateChallenges(count: number): { expected_count: number; prompt: string }[];
}
declare module '*fingerprint-core.js' {
  export function parseNumbers(text: string): number[];
  export function requestedNumbers(numbers: number[], count: number): number[];
  export function countNumbers(numbers: number[]): number[];
  export function hellingerFeature(counts: number[]): number[];
  export function orderedBlockFeature(numbers: number[]): number[];
}
