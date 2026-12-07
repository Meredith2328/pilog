<p align="center"><strong>pilog</strong> 是一个面向 Obsidian 工作流的像素风静态博客生成器：读取 <code>blogs/</code> 下的 Markdown，生成带卡片、清单与图谱三种视图的静态站点。</p>

<p align="center">
  <img src="screenshots/preview-cards.png" alt="pilog preview" width="85%" />
</p>

<p align="center">
  <a href="GUIDE.md">完整指南</a> ·
  <a href="mobile/README.md">手机写作 App</a> ·
  <a href="blogs/posts/toy/pilog-blog.md">配置与设计说明</a>
</p>

---

## 快速上手

需要 Python 3.10+：

```bash
python -m pip install -r requirements.txt
python pilog.py build            # 构建静态站点到 docs/
python pilog.py serve --watch    # 本地预览 http://127.0.0.1:8000/，工作台在 /manager
```

常用命令：

```bash
python pilog.py list                     # 列出全部文章
python pilog.py import <目录>             # 批量导入 Markdown 笔记
python pilog.py publish -m "发布说明"     # 构建并同步至部署仓库
```

## 目录约定

```text
blogs/          # Obsidian 仓库根目录（nav.md 导航、assets/ 图片、posts/ 文章）
config.json     # 站点信息、分页、giscus 评论与社交链接
generator/      # 生成器模板、样式与脚本
mobile/         # 离线写作页打包的 Android App
```

## 文档

- [**完整使用指南**](./GUIDE.md)（Obsidian 语法、所见即所得工作台、手机写作、导航与配置、GitHub Pages 自动部署、FAQ）
- [**手机写作 App 构建说明**](./mobile/README.md)
- [**许可协议**](./LICENSE)（MIT）
