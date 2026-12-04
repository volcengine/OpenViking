---
'@openviking/react': patch
---

## en-US

- Render processed videos with the transcript and extracted-frame tabs from the first frame of the preview, and keep the expand control readable in both themes.
- Fall back to native video controls when the lookup for transcript and extracted frames times out.
- Keep the loading indicator in place until the downloaded video can display its first frame, then show the player and available tabs together.

## zh-CN

- 处理后的视频从首次渲染起就显示转录文稿和抽帧图片页签，并让全屏按钮在浅色和深色主题下都清晰可见。
- 转录文稿和抽帧图片的目录查询超时后，使用原生播放器控件继续预览。
- 下载视频后的首帧解码期间保持加载提示的位置，首帧可用后一起显示播放器和可用页签。
