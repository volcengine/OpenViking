/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable @typescript-eslint/no-explicit-any */
function generateRandomString(length: number) {
  let result = "";
  const characters =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const charactersLength = characters.length;
  for (let i = 0; i < length; i++) {
    result += characters.charAt(Math.floor(Math.random() * charactersLength));
  }
  return result;
}

/**
 * 将 HEIC/HEIF 或 TIFF/TIF 图片转换为 JPEG，并返回对象 URL
 * - HEIC/HEIF：使用 heic-to 转为 JPEG
 * - TIFF/TIF：使用 utif 解析像素数据，绘制到 Canvas 后导出 JPEG
 * - 其他格式：直接返回原文件的对象 URL
 * @param file 输入图片文件
 * @returns 转换后的 JPEG 对象 URL；若转换失败或无需转换，则返回原文件 URL
 */
export const convertHeicToJpeg = async (file: File): Promise<string> => {
  // 检查扩展名和 MIME
  const nameArr = file.name?.split(".") || [];
  const suffix = (nameArr.pop() || "").toLowerCase();
  const mime = (file.type || "").toLowerCase();
  const isHeicOrHeif =
    suffix === "heic" ||
    suffix === "heif" ||
    mime.includes("heic") ||
    mime.includes("heif");
  const isTiff =
    suffix === "tif" ||
    suffix === "tiff" ||
    suffix === "exif" ||
    mime.includes("image/tiff") ||
    mime.includes("tiff") ||
    mime.includes("image/exif");

  if (isHeicOrHeif) {
    try {
      const { heicTo } = await import("heic-to");
      const convertedBlob = (await heicTo({
        blob: file,
        type: "image/jpeg",
        quality: 0.8,
      })) as Blob;
      const randomString = generateRandomString(10);
      const convertedFile = new File(
        [convertedBlob],
        `experience_${randomString}.jpg`,
        { type: "image/jpeg" },
      );
      return URL.createObjectURL(convertedFile);
    } catch (error) {
      console.error("HEIC/HEIF 转换失败:", error);
      return URL.createObjectURL(file);
    }
  } else if (isTiff) {
    try {
      const mod = await import("utif");
      // 兼容 utif 的 default 导出与命名导出两种形式
      const UTIF: any = (mod as any).default || mod;

      // 读取原始字节并解析 IFD
      const buffer = await file.arrayBuffer();
      const u8 = new Uint8Array(buffer);
      const ifds = UTIF.decode(u8);
      if (!ifds || ifds.length === 0) {
        console.warn("TIFF 解析失败：未找到 IFD");
        return URL.createObjectURL(file);
      }

      const ifd = ifds[0];
      // 有些情况需要 decodeImage 来填充 IFD 的宽高等信息
      try {
        UTIF.decodeImage(u8, ifd);
      } catch (_) {
        // 忽略像素解码失败，后续尝试读取标签的宽高
      }

      // 提取宽高与像素
      const width: number =
        (ifd.width as number) ?? (ifd.t256 as number) ?? (ifd[256] as number);
      const height: number =
        (ifd.height as number) ?? (ifd.t257 as number) ?? (ifd[257] as number);

      const rgba: Uint8Array | undefined = UTIF.toRGBA8
        ? (UTIF.toRGBA8(ifd) as Uint8Array)
        : undefined;

      if (!rgba || !width || !height || width <= 0 || height <= 0) {
        console.warn("TIFF 转换失败：无法获取像素或宽高");
        return URL.createObjectURL(file);
      }

      // 绘制到 Canvas 并导出 JPEG
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        console.warn("TIFF 转换失败：无法获取 Canvas 上下文");
        return URL.createObjectURL(file);
      }
      const imageData = ctx.createImageData(width, height);
      imageData.data.set(rgba);
      ctx.putImageData(imageData, 0, 0);

      const jpegBlob = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob((b) => resolve(b), "image/jpeg", 0.8);
      });
      if (!jpegBlob) {
        console.warn("TIFF 转换失败：导出 JPEG 为空");
        return URL.createObjectURL(file);
      }

      const randomString = generateRandomString(10);
      const convertedFile = new File(
        [jpegBlob],
        `experience_${randomString}.jpg`,
        { type: "image/jpeg" },
      );
      return URL.createObjectURL(convertedFile);
    } catch (error) {
      console.error("TIFF 转换失败:", error);
      return URL.createObjectURL(file);
    }
  } else {
    return URL.createObjectURL(file);
  }
};
