# Allen Xu

使用 Astro 构建的个人博客，部署在 GitHub Pages：<https://allenxu93.github.io>

## 本地预览

需要 Node.js 22.12 或更新版本：

```sh
npm ci
npm run dev
```

运行 `npm run build` 可生成静态产物到 `dist/`，`npm run preview` 可本地预览构建结果。

## 部署

推送到 `main` 分支后，GitHub Actions（`.github/workflows/deploy.yml`）会自动构建并发布到 GitHub Pages。
