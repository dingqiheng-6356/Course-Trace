# 安全与隐私

CourseTrace 会在本机处理课程内容、学习笔记和模型 API Key。提交 Issue、Pull Request 或日志前，请先删除以下内容：

- `data/`、`课程库/`、`.runtime/` 中的任何文件；
- 模型 API Key、`data/model-key.bin`、含凭据的请求截图；
- 包含个人目录、账户信息或未公开课程资料的日志。

API Key 由 Windows DPAPI 加密保存，但请不要在公开渠道提交它。若发现安全问题，请通过仓库的 GitHub Security Advisories 私下报告，不要在公开 Issue 中披露利用细节。
