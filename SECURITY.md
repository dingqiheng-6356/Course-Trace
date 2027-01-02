# 安全与隐私

CourseTrace 会在本机处理课程内容、学习笔记和模型 API Key。提交 Issue、Pull Request 或日志前，请先删除以下内容：

- `data/`、`课程库/`、`.runtime/` 中的任何文件；
- 模型 API Key、`data/model-key.bin`、含凭据的请求截图；
- 包含个人目录、账户信息或未公开课程资料的日志；
- 画面理解生成的临时视频/截图（`data/tmp/vision-*`，处理结束后会自动删除），以及任何带画面文字的本地快照。

画面理解只在本机处理视频帧，不上传帧图片到云端；提取出的画面文字和课程资料一样会进入你配置的模型请求。

API Key 由 Windows DPAPI 加密保存，但请不要在公开渠道提交它。若发现安全问题，请通过仓库的 GitHub Security Advisories 私下报告，不要在公开 Issue 中披露利用细节。
