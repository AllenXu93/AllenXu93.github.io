import rss from '@astrojs/rss';
import type { APIRoute } from 'astro';
import { posts } from '../lib/posts';
import { description, siteTitle } from '../lib/site';

export const GET: APIRoute = ({ site }) =>
  rss({
    title: siteTitle,
    description,
    site: site!,
    customData: '<language>zh-CN</language>',
    items: posts.map(({ title, href, markdown, summary }) => ({
      title,
      link: href,
      description: markdown?.frontmatter.description ?? summary,
      pubDate: markdown?.frontmatter.pubDate,
    })),
  });
