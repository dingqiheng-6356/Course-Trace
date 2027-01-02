# Third-party notice

CourseTrace's initial product direction and the foreground-window + Bilibili knowledge-map concept come from `dsh-video-coursemap` 2.0.0 by linner1224, distributed under the MIT License:

<https://github.com/linner1224/dsh-video-coursemap>

The original license text is reproduced below.

```text
MIT License

Copyright (c) 2026 dsh-video-coursemap contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The Word renderer in this repository is a new implementation using python-docx. It does not bundle that package's scripts. `dsh-memory-evolve` is used at runtime only through its installed DSH tools and is not redistributed here.

Optional local dependencies (`faster-whisper`, `yt-dlp`, `imageio-ffmpeg`, and optionally `rapidocr_onnxruntime`) are installed by the user's own setup scripts into `.runtime` and are not redistributed with this repository. Windows built-in OCR is used through the operating system API and is not bundled. The optional local VLM feature only calls a user-run OpenAI-compatible service on a loopback address (for example Ollama or LM Studio); no VLM model weights or model runtime are bundled or downloaded by this repository.
