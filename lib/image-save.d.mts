export type ScreenshotImage = {
  data: string;
  mimeType: "image/png" | "image/jpeg";
  width?: number;
  height?: number;
};

export type SavedImage = {
  path: string;
  bytes: number;
  sha256: string;
  mimeType: ScreenshotImage["mimeType"];
  width: number;
  height: number;
};

export function decodeImageData(data: string): Buffer;
export function checkImageDimensions(bytes: Buffer, mimeType: string): boolean;
export function saveImage(
  cwd: string,
  saveImagePath: string,
  image: ScreenshotImage,
  overwrite?: boolean,
): Promise<SavedImage>;
