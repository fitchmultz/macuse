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

export type ImageSaveOptions = Pick<ScreenshotImage, "width" | "height"> & {
  cwd?: string;
  overwrite?: boolean;
};

export function attachTransferredImageBytes(
  screenshot: Record<string, unknown>,
  bytes: Buffer,
): void;
export function takeTransferredImageBytes(screenshot: unknown): Buffer | undefined;
export function saveImageBytes(
  bytes: Buffer,
  mimeType: ScreenshotImage["mimeType"],
  savePath: string,
  options?: ImageSaveOptions,
): Promise<SavedImage>;
export function saveImageBase64(
  data: string,
  mimeType: ScreenshotImage["mimeType"],
  savePath: string,
  options?: ImageSaveOptions,
): Promise<SavedImage>;
export function saveImage(
  cwd: string,
  saveImagePath: string,
  image: ScreenshotImage,
  overwrite?: boolean,
): Promise<SavedImage>;
