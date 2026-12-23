/** Pane backgrounds. Their values are the `data-color` rules in styles.css. */
export const colors = ["black", "blue", "green", "purple", "brown"] as const;
export type Color = (typeof colors)[number];

export const colorOf = (name: string): Color => colors.find((color) => color === name) ?? "black";

/** Size of the ping text, in pixels. */
export const textSizes = { normal: 12.5, large: 16, larger: 20, huge: 26 };
export type TextSize = keyof typeof textSizes;

export const textSizeOf = (name: string): TextSize => (name in textSizes ? (name as TextSize) : "normal");

export const rowHeight = (size: number) => Math.round(size * 1.5);
