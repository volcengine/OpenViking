/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { imageDimensionsFromData } from "image-dimensions";
import { MODEL_LIMITS, modelLimitError } from "./model-limits";

type CropArguments = [number, number, number, number, ImageBitmapOptions?];
type BitmapArguments = [ImageBitmapOptions?] | CropArguments;

const unsupportedImage = () =>
  new Error("无法在解码前校验此 3D 贴图的尺寸，请下载后查看。");

/** 每个解析 Worker 独占一个预算；保留的图片与正在解码的图片共同占用预算。 */
export const createModelImageDecoder = (
  decode: typeof createImageBitmap,
  onFailure: (error: Error) => void,
) => {
  let pixels = 0;
  let failure: Error | undefined;
  let tail = Promise.resolve();
  const images = new Set<ImageBitmap>();
  const fail = (error: Error): never => {
    failure ??= error;
    onFailure(failure);
    throw failure;
  };
  const check = (width: number, height: number) => {
    if (
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width <= 0 ||
      height <= 0 ||
      width > MODEL_LIMITS.textureDimension ||
      height > MODEL_LIMITS.textureDimension ||
      width * height * 4 > MODEL_LIMITS.textureUploadBytes
    )
      fail(modelLimitError());
  };
  const dimensions = async (source: ImageBitmapSource) => {
    if (source instanceof Blob) {
      if (source.size > MODEL_LIMITS.resourceBytes) fail(modelLimitError());
      // 只读有界文件头，不通过解码来探测大小，未知/过长文件头也不盲目解码。
      const header = new Uint8Array(
        await source.slice(0, MODEL_LIMITS.textureHeaderBytes).arrayBuffer(),
      );
      let size: { width: number; height: number } | undefined;
      try {
        size = imageDimensionsFromData(header);
      } catch {
        return fail(unsupportedImage());
      }
      // FBX 常见的 BMP 不在通用库的格式列表中；只接受可验证的标准 DIB 头。
      if (
        !size &&
        header.length >= 26 &&
        header[0] === 0x42 &&
        header[1] === 0x4d
      ) {
        const view = new DataView(
          header.buffer,
          header.byteOffset,
          header.byteLength,
        );
        const dib = view.getUint32(14, true);
        if (dib === 12)
          size = {
            width: view.getUint16(18, true),
            height: view.getUint16(20, true),
          };
        else if (dib >= 40)
          size = {
            width: view.getInt32(18, true),
            height: Math.abs(view.getInt32(22, true)),
          };
      }
      if (!size) return fail(unsupportedImage());
      return size;
    }
    const size = source as {
      width?: number;
      height?: number;
      codedWidth?: number;
      codedHeight?: number;
    };
    return {
      width: Math.max(size.width ?? 0, size.codedWidth ?? 0),
      height: Math.max(size.height ?? 0, size.codedHeight ?? 0),
    };
  };

  function createBitmap(
    source: ImageBitmapSource,
    options?: ImageBitmapOptions,
  ): Promise<ImageBitmap>;
  function createBitmap(
    source: ImageBitmapSource,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    options?: ImageBitmapOptions,
  ): Promise<ImageBitmap>;
  function createBitmap(source: ImageBitmapSource, ...args: BitmapArguments) {
    const task = tail.then(async () => {
      if (failure) throw failure;
      const size = await dimensions(source);
      if (failure) throw failure;
      check(size.width, size.height);
      const crop =
        typeof args[0] === "number" ? (args as CropArguments) : undefined;
      const options = crop
        ? crop[4]
        : (args[0] as ImageBitmapOptions | undefined);
      const cropWidth = crop ? Math.ceil(Math.abs(crop[2])) : size.width;
      const cropHeight = crop ? Math.ceil(Math.abs(crop[3])) : size.height;
      let width = options?.resizeWidth ?? cropWidth;
      let height = options?.resizeHeight ?? cropHeight;
      if (options?.resizeWidth && !options.resizeHeight)
        height = Math.ceil((width * cropHeight) / cropWidth);
      if (options?.resizeHeight && !options.resizeWidth)
        width = Math.ceil((height * cropWidth) / cropHeight);
      width = Math.max(size.width, cropWidth, width);
      height = Math.max(size.height, cropHeight, height);
      check(width, height);
      const reserved = width * height;
      if (
        pixels + reserved > MODEL_LIMITS.texturePixels ||
        images.size >= MODEL_LIMITS.textures
      )
        fail(modelLimitError());
      pixels += reserved;
      try {
        const image = crop
          ? await decode(source, crop[0], crop[1], crop[2], crop[3], crop[4])
          : await decode(source, options);
        if (failure) {
          image.close();
          throw failure;
        }
        if (
          image.width > MODEL_LIMITS.textureDimension ||
          image.height > MODEL_LIMITS.textureDimension ||
          image.width * image.height > reserved
        ) {
          image.close();
          fail(modelLimitError());
        }
        images.add(image);
        return image;
      } catch (error) {
        pixels -= reserved;
        throw error;
      }
    });
    // 串行解码，普通解码失败归还预算；超限后后续队列直接失败。
    tail = task.then(
      () => {},
      () => {},
    );
    return task;
  }
  return {
    createImageBitmap: createBitmap,
    dispose: () => {
      failure ??= new DOMException("Aborted", "AbortError");
      images.forEach((image) => image.close());
      images.clear();
    },
  };
};
