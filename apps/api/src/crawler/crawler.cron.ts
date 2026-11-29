import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { OnApplicationBootstrap } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ZTTeamFetcherService } from './fetcher.service';
import { ZTTeamWordpressService } from '../wordpress/wordpress.service';
import { ZTTeamCrawlerService } from './crawler.service';
import Parser from 'rss-parser';
import { TelegramService, ztteam_extractErrorMessage } from '../telegram/telegram.service';

@Injectable()
export class ZTTeamCrawlerCron implements OnApplicationBootstrap {
  private readonly logger = new Logger(ZTTeamCrawlerCron.name);
  private rssParser: Parser;
  private isRunning = false;
  /** ZTTeam Watchdog: thời điểm bắt đầu lượt chạy hiện tại, dùng để phát hiện cron bị treo */
  private runStartedAt = 0;
  /** Thời gian tối đa cho 1 nguồn cào trước khi bỏ qua (tránh 1 request treo khóa toàn bộ crawler) */
  private static readonly SOURCE_TIMEOUT_MS = 15 * 60 * 1000;
  /** Nếu 1 lượt chạy kéo dài quá ngưỡng này thì coi như bị treo và tự giải phóng khóa */
  private static readonly STALE_LOCK_MS = 60 * 60 * 1000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly fetcherService: ZTTeamFetcherService,
    private readonly wordpressService: ZTTeamWordpressService,
    private readonly telegramService: TelegramService,
    private readonly crawlerService: ZTTeamCrawlerService,
  ) {
    this.rssParser = new Parser({
      timeout: 10000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      },
    });
  }

  onApplicationBootstrap() {
    if (process.env.ENABLE_AUTO_CRON === 'false') {
      this.logger.log('Auto-Crawler Cron is disabled via ENABLE_AUTO_CRON=false');
      return;
    }
    this.logger.log('Application started, triggering initial crawler run...');
    this.ztteam_handleCron();
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async ztteam_handleCron() {
    if (process.env.ENABLE_AUTO_CRON === 'false') {
      return;
    }
    if (this.isRunning) {
      const runningForMs = Date.now() - this.runStartedAt;
      if (runningForMs < ZTTeamCrawlerCron.STALE_LOCK_MS) {
        this.logger.warn('Crawler cron is already running, skipping this tick');
        return;
      }
      /** ZTTeam Watchdog: lượt chạy trước bị treo quá lâu -> giải phóng khóa để crawler tiếp tục hoạt động */
      const msg = `[CRAWLER WATCHDOG] Crawler cron bị treo ${Math.round(runningForMs / 60000)} phút. Tự động giải phóng khóa và chạy lại.`;
      this.logger.error(msg);
      this.telegramService.ztteam_sendMessage(`🚨 ${msg}`).catch(() => {});
    }
    this.isRunning = true;
    const myRunStartedAt = Date.now();
    this.runStartedAt = myRunStartedAt;
    this.logger.log('Starting Auto-Crawler Cron...');

    try {
      const sources = await this.prisma.ztteam_crawl_sources.findMany({
        where: { enabled: true },
        include: { target_site: true },
        take: 50, /** Batch limit */
      });

      for (const source of sources) {
        if (!source.target_site) continue;
        
        /** Determine the interval in milliseconds based on frequency_cron */
        let intervalMs = 0;
        switch (source.frequency_cron) {
          case '0 */5 * * * *': intervalMs = 5 * 60 * 1000; break;
          case '0 */15 * * * *': intervalMs = 15 * 60 * 1000; break;
          case '0 */30 * * * *': intervalMs = 30 * 60 * 1000; break;
          case '0 */1 * * *': intervalMs = 1 * 60 * 60 * 1000; break;
          case '0 */2 * * *': intervalMs = 2 * 60 * 60 * 1000; break;
          case '0 */3 * * *': intervalMs = 3 * 60 * 60 * 1000; break;
          case '0 */4 * * *': intervalMs = 4 * 60 * 60 * 1000; break;
          case '0 */6 * * *': intervalMs = 6 * 60 * 60 * 1000; break;
          case '0 */12 * * *': intervalMs = 12 * 60 * 60 * 1000; break;
          case '0 0 * * *': intervalMs = 24 * 60 * 60 * 1000; break;
          default: intervalMs = 60 * 60 * 1000; /** Default 1 hour instead of 2 mins */
        }

        /** Check last crawl time */
        const lastCrawl = await this.prisma.ztteam_crawl_history.findFirst({
          where: { source_id: source.id },
          orderBy: { created_at: 'desc' }
        });

        if (lastCrawl) {
          const timeSinceLastCrawl = Date.now() - new Date(lastCrawl.created_at).getTime();
          if (timeSinceLastCrawl < intervalMs) {
            this.logger.debug(`Skipping source ${source.source_url} (Crawled recently. Next run in ${Math.round((intervalMs - timeSinceLastCrawl) / 60000)} mins)`);
            continue;
          }
        }

        /** ZTTeam Queue Cap: Nếu mọi Fanpage nhận bài từ nguồn này đã đủ bài tồn -> bỏ qua, không tốn AI/WP/ổ cứng */
        try {
          if (!(source.target_site as any).is_manual) {
            const category = source.source_category ? String(source.source_category) : '';
            const links = await this.prisma.ztteam_page_sources.findMany({
              where: {
                target_site_id: source.target_site_id,
                is_active: true,
                ...(category
                  ? { OR: [{ target_category_id: null }, { target_category_id: '' }, { target_category_id: category }] }
                  : {}),
              },
              include: { page: true },
            });
            const pages = links.map(l => l.page).filter((p: any) => p && p.is_active);
            if (pages.length > 0) {
              const withCapacity = await this.crawlerService.ztteam_getPageIdsWithQueueCapacity(pages);
              if (withCapacity.size === 0) {
                this.logger.log(`[Queue Cap] Bỏ qua nguồn ${source.source_url}: ${pages.length} Fanpage liên kết đều đã đủ bài tồn.`);
                continue;
              }
            }
          }
        } catch (capErr: any) {
          this.logger.warn(`[Queue Cap] Không kiểm tra được hàng đợi cho nguồn ${source.source_url}: ${capErr.message}`);
        }

        this.logger.log(`Crawling source: ${source.source_url} for site: ${source.target_site.wp_url}`);

        let timeoutHandle: NodeJS.Timeout | undefined;
        try {
          /** ZTTeam Watchdog: giới hạn thời gian cho từng nguồn, nguồn treo sẽ bị bỏ qua để xử lý nguồn tiếp theo */
          await Promise.race([
            this.ztteam_crawlSource(source),
            new Promise((_, reject) => {
              timeoutHandle = setTimeout(
                () => reject(new Error(`Source crawl timed out after ${ZTTeamCrawlerCron.SOURCE_TIMEOUT_MS / 60000} minutes`)),
                ZTTeamCrawlerCron.SOURCE_TIMEOUT_MS,
              );
            }),
          ]);
        } catch (error: any) {
          this.logger.error(`Failed to crawl source ${source.source_url} (${source.id}): ${error.message}`);
        } finally {
          if (timeoutHandle) clearTimeout(timeoutHandle);
        }

        /** Nếu watchdog đã giải phóng khóa và một lượt mới đã bắt đầu thì dừng lượt cũ này */
        if (this.runStartedAt !== myRunStartedAt) {
          this.logger.warn('Stale crawler run detected after watchdog reset. Stopping old run.');
          return;
        }
      }
    } catch (error: any) {
      this.logger.error(`Crawler cron failed: ${error.message}`);
    } finally {
      /** Chỉ nhả khóa nếu đây vẫn là lượt chạy hiện hành (không ghi đè khóa của lượt mới sau watchdog) */
      if (this.runStartedAt === myRunStartedAt) {
        this.isRunning = false;
        this.logger.log('Auto-Crawler Cron finished.');
      }
    }
  }

  /**
   * ZTTeam: Tạo URL phân trang linh hoạt cho nguồn cào bài viết (hỗ trợ WordPress và CMS thông dụng)
   */
  private ztteam_generatePageUrl(sourceUrl: string, pageNum: number): string {
    if (pageNum <= 1) {
      return sourceUrl;
    }
    try {
      const urlObj = new URL(sourceUrl);
      let pathname = urlObj.pathname;
      if (/\/page\/\d+\/?$/i.test(pathname)) {
        pathname = pathname.replace(/\/page\/\d+\/?$/i, `/page/${pageNum}/`);
      } else {
        pathname = pathname.replace(/\/+$/, '') + `/page/${pageNum}/`;
      }
      urlObj.pathname = pathname;
      return urlObj.toString();
    } catch {
      return sourceUrl;
    }
  }

  /**
   * ZTTeam: Bóc tách danh sách link bài viết chuẩn từ một trang chỉ định (hỗ trợ RSS, Cheerio HTML và Smart Proxy)
   */
  private async ztteam_extractArticleLinksFromPage(pageUrl: string, source: any, pageNum: number): Promise<string[]> {
    const extractedSet = new Set<string>();

    /** Nếu là trang 1 và URL nguồn có thể là RSS feed */
    if (pageNum === 1) {
      try {
        const feed = await this.rssParser.parseURL(pageUrl);
        if (feed.items && feed.items.length > 0) {
          const baseUrl = new URL(pageUrl);
          for (const item of feed.items) {
            if (item.link && this.fetcherService.ztteam_isArticleUrl(item.link, baseUrl.hostname)) {
              extractedSet.add(item.link);
              if (extractedSet.size >= 15) break;
            }
          }
          if (extractedSet.size > 0) {
            return Array.from(extractedSet);
          }
        }
      } catch (e) {
        /** Không phải RSS feed, tiếp tục cào bằng HTML trực tiếp */
      }
    }

    /** Bóc tách HTML trực tiếp */
    try {
      const html = await this.fetcherService.ztteam_fetchHtml(pageUrl);
      const cheerio = require('cheerio');
      const $ = cheerio.load(html);

      /** Loại bỏ các thành phần menu, widget, sidebar, pagination để tránh cào nhầm */
      $('header, footer, nav, aside, .sidebar, .widget, .menu, #menu, .nav-menu, .navigation, .pagination, .breadcrumbs, .breadcrumb, .site-header, .site-footer, .top-bar, .sub-menu, .dropdown-menu').remove();

      const baseUrl = new URL(pageUrl);
      const articleSelectors = [
        'article a',
        'h1 a', 'h2 a', 'h3 a', 'h4 a',
        '.entry-title a', '.post-title a', '.card-title a', '.story-card a', '.article-card a',
        '.post-item a', '.blog-post a', '.story-item a', '.item-title a'
      ];

      $(articleSelectors.join(', ')).each((_: number, el: any) => {
        let href = $(el).attr('href');
        if (!href) return;
        try {
          if (href.startsWith('/')) {
            href = `${baseUrl.origin}${href}`;
          }
          const linkUrl = new URL(href);
          if (this.fetcherService.ztteam_isArticleUrl(linkUrl.href, baseUrl.hostname)) {
            extractedSet.add(linkUrl.href);
          }
        } catch {}
      });

      if (extractedSet.size < 5) {
        $('a').each((_: number, el: any) => {
          let href = $(el).attr('href');
          if (!href) return;
          try {
            if (href.startsWith('/')) {
              href = `${baseUrl.origin}${href}`;
            }
            const linkUrl = new URL(href);
            if (this.fetcherService.ztteam_isArticleUrl(linkUrl.href, baseUrl.hostname)) {
              extractedSet.add(linkUrl.href);
            }
          } catch {}
        });
      }

      if (extractedSet.size === 0) {
        this.logger.log(`No direct HTML article links on ${pageUrl}. Falling back to Smart Proxy extraction...`);
        const proxyLinks = await this.fetcherService.ztteam_extractArticleLinksViaProxy(pageUrl);
        for (const pl of proxyLinks) {
          extractedSet.add(pl);
        }
      }
    } catch (htmlErr: any) {
      if (htmlErr.message?.includes('404')) {
        this.logger.log(`Page ${pageUrl} returned 404 (End of pagination).`);
        return [];
      }
      this.logger.warn(`Direct HTML scrape failed for ${pageUrl}: ${htmlErr.message}. Attempting Smart Proxy extraction...`);
      try {
        const proxyLinks = await this.fetcherService.ztteam_extractArticleLinksViaProxy(pageUrl);
        for (const pl of proxyLinks) {
          extractedSet.add(pl);
        }
      } catch (proxyErr: any) {
        this.logger.error(`Smart proxy extraction also failed for ${pageUrl}: ${proxyErr.message}`);
      }
    }

    return Array.from(extractedSet).slice(0, 15);
  }

  /**
   * ZTTeam: Tự động phát hiện và bóc tách link bài viết từ Sitemap của website nguồn.
   * Hỗ trợ tự động vượt Cloudflare / chặn IP bằng Smart Proxy fallback khi tải Sitemap XML.
   */
  private async ztteam_extractArticleLinksFromSitemap(sourceUrl: string): Promise<string[]> {
    try {
      const baseUrl = new URL(sourceUrl);
      const origin = baseUrl.origin;
      const sitemapCandidates = [
        `${origin}/sitemap-posts.xml`,
        `${origin}/wp-sitemap-posts-post-1.xml`,
        `${origin}/post-sitemap.xml`,
        `${origin}/sitemap.xml`,
        `${origin}/sitemap_index.xml`,
      ];

      const fetchWithFallback = async (targetUrl: string): Promise<string | null> => {
        try {
          const res = await fetch(targetUrl, {
            signal: AbortSignal.timeout(8000),
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
              'Accept': 'application/xml, text/xml, */*'
            }
          });
          if (res.ok) {
            return await res.text();
          }
        } catch (e) {}

        // Fallback qua Smart Proxy (Jina) nếu bị Cloudflare 403 / timeout / chặn IP
        try {
          const proxyRes = await fetch(`https://r.jina.ai/${targetUrl}`, {
            signal: AbortSignal.timeout(20000),
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/122.0.0.0' }
          });
          if (proxyRes.ok) {
            return await proxyRes.text();
          }
        } catch (e) {}
        return null;
      };

      for (const smUrl of sitemapCandidates) {
        try {
          const text = await fetchWithFallback(smUrl);
          if (!text) continue;

          // Trích xuất tất cả URLs có trong text (hỗ trợ cả XML <loc>... và Markdown [url](url))
          const allUrls = [...text.matchAll(/https?:\/\/[^\s\)\<\>\"'\]\[]+/g)].map(m => m[0].replace(/[\]\)\,\.]+$/, ''));
          if (allUrls.length === 0) continue;

          // Kiểm tra xem có sitemap con cho bài viết không (VD: sitemap-posts.xml, post-sitemap.xml, wp-sitemap-posts-post-*.xml)
          const subSitemaps = allUrls.filter(u => u.endsWith('.xml') && /(?:post|story|article)/i.test(u) && u !== smUrl);
          if (subSitemaps.length > 0) {
            for (const subSm of subSitemaps.slice(0, 5)) {
              try {
                const subText = await fetchWithFallback(subSm);
                if (!subText) continue;
                const subUrls = [...subText.matchAll(/https?:\/\/[^\s\)\<\>\"'\]\[]+/g)].map(m => m[0].replace(/[\]\)\,\.]+$/, ''));
                const articleUrls = subUrls.filter(u => !u.endsWith('.xml') && this.fetcherService.ztteam_isArticleUrl(u, baseUrl.hostname));
                if (articleUrls.length > 0) {
                  return [...new Set(articleUrls)];
                }
              } catch (e) {}
            }
          }

          // Trích xuất trực tiếp bài viết từ sitemap hiện tại
          const articleUrls = allUrls.filter(u => !u.endsWith('.xml') && this.fetcherService.ztteam_isArticleUrl(u, baseUrl.hostname));
          if (articleUrls.length > 0) {
            return [...new Set(articleUrls)];
          }
        } catch (e) {}
      }
    } catch (e) {}
    return [];
  }

  private async ztteam_crawlSource(source: any) {
    const urlsToFetch: string[] = [];
    const targetWpUrl = source.target_site?.wp_url || '';
    const sourceUrl = source.source_url || '';

    /** Chỉ giới hạn thời gian xuất bản nếu nguồn cào cấu hình rõ ràng maxArticleAgeDays > 0 */
    let maxArticleAgeDays = 0;
    try {
      const rules = JSON.parse(source.extract_rules_json || '{}');
      if (rules.maxArticleAgeDays && Number(rules.maxArticleAgeDays) > 0) {
        maxArticleAgeDays = Number(rules.maxArticleAgeDays);
      }
    } catch (e) {}
    const isAgeRestricted = maxArticleAgeDays > 0;
    const MAX_AGE_MS = maxArticleAgeDays * 24 * 60 * 60 * 1000;

    /** Xác định batchSize: Mặc định 3 bài/lần chạy (thay vì 1 bài), tối đa 20 bài */
    let maxArticlesPerCycle = 3;
    try {
      const rules = JSON.parse(source.extract_rules_json || '{}');
      if (rules.batchSize && Number(rules.batchSize) > 0) {
        maxArticlesPerCycle = Math.max(1, Math.min(20, parseInt(rules.batchSize, 10)));
      }
    } catch (e) {}

    /** BƯỚC 1: Quét Sitemap tự động nếu có */
    try {
      const sitemapArticles = await this.ztteam_extractArticleLinksFromSitemap(source.source_url);
      if (sitemapArticles && sitemapArticles.length > 0) {
        this.logger.log(`[Sitemap] Tìm thấy ${sitemapArticles.length} link bài viết từ sitemap của ${source.source_url}`);
        
        // Đảo ngược để ưu tiên bài mới nhất nếu sitemap xếp theo thứ tự cũ -> mới (ví dụ ID tăng dần)
        const candidates = sitemapArticles.slice();
        const firstNum = (candidates[0].match(/\/(\d+)\/?$/) || [])[1];
        const lastNum = (candidates[candidates.length - 1].match(/\/(\d+)\/?$/) || [])[1];
        if (firstNum && lastNum && parseInt(firstNum, 10) < parseInt(lastNum, 10)) {
          candidates.reverse();
        }

        // Tối ưu DB: Lấy trạng thái batch 300 candidates đầu tiên
        const batchCheck = candidates.slice(0, 300);
        const existingRecords = await this.prisma.ztteam_crawl_history.findMany({
          where: {
            source_id: source.id,
            url: { in: batchCheck }
          },
          select: { url: true, status: true }
        });
        const processedSet = new Set(
          existingRecords
            .filter(r => r.status === 'SUCCESS' || r.status.startsWith('SKIPPED') || r.status === 'FAILED')
            .map(r => r.url)
        );

        for (const url of candidates) {
          let isProcessed = false;
          if (batchCheck.includes(url)) {
            isProcessed = processedSet.has(url);
          } else {
            const h = await this.prisma.ztteam_crawl_history.findUnique({
              where: { source_id_url: { source_id: source.id, url } }
            });
            isProcessed = !!(h && (h.status === 'SUCCESS' || h.status.startsWith('SKIPPED') || h.status === 'FAILED'));
          }

          if (!isProcessed) {
            urlsToFetch.push(url);
            if (urlsToFetch.length >= maxArticlesPerCycle * 5) {
              break;
            }
          }
        }
      }
    } catch (smErr: any) {
      this.logger.debug(`Sitemap discovery skipped for ${source.source_url}: ${smErr.message}`);
    }

    /** BƯỚC 2: Nếu Sitemap không có bài mới, quét phân trang động (Flexible Pagination) */
    if (urlsToFetch.length === 0) {
      let maxScanPages = 20;
      try {
        const rules = JSON.parse(source.extract_rules_json || '{}');
        if (rules.maxScanPages && Number(rules.maxScanPages) > 0) {
          maxScanPages = Math.max(1, Math.min(100, parseInt(rules.maxScanPages, 10)));
        }
      } catch (e) {}

      let previousPageKey = '';
      let consecutiveEmptyPages = 0;

      for (let p = 1; p <= maxScanPages; p++) {
        const pageUrl = this.ztteam_generatePageUrl(source.source_url, p);
        this.logger.log(`[Trang ${p}/${maxScanPages}] Đang quét link bài viết từ nguồn: ${pageUrl}`);

        const pageArticles = await this.ztteam_extractArticleLinksFromPage(pageUrl, source, p);

        if (pageArticles.length === 0) {
          consecutiveEmptyPages++;
          if (consecutiveEmptyPages >= 2 || p === 1) {
            this.logger.log(`[Trang ${p}] Không tìm thấy link bài viết nào (hết trang hoặc 404). Kết thúc quét phân trang cho ${source.source_url}.`);
            break;
          }
          continue;
        }
        consecutiveEmptyPages = 0;

        /** Phát hiện lặp trang (website không hỗ trợ /page/N/) */
        const pageKey = pageArticles.slice().sort().join('|');
        if (p > 1 && pageKey === previousPageKey) {
          this.logger.log(`[Trang ${p}] Trùng lặp hoàn toàn với trang trước (website không hỗ trợ phân trang /page/N/). Kết thúc quét phân trang cho ${source.source_url}.`);
          break;
        }
        previousPageKey = pageKey;

        /** Kiểm tra nếu nguồn cào cấu hình giới hạn ngày xuất bản */
        let allArticlesOnPageTooOld = isAgeRestricted;

        /** Kiểm tra lịch sử xem bài nào trên trang này CHƯA được cào */
        const unCrawledOnThisPage: string[] = [];
        for (const url of pageArticles) {
          if (isAgeRestricted) {
            const urlDateMatch = url.match(/\b(202\d)[\/\-_](0[1-9]|1[0-2])[\/\-_](0[1-9]|[12]\d|3[01])\b/);
            if (urlDateMatch) {
              const articleDate = new Date(`${urlDateMatch[1]}-${urlDateMatch[2]}-${urlDateMatch[3]}`);
              if (!isNaN(articleDate.getTime()) && (Date.now() - articleDate.getTime() > MAX_AGE_MS)) {
                try {
                  await this.prisma.ztteam_crawl_history.upsert({
                    where: { source_id_url: { source_id: source.id, url } },
                    create: { source_id: source.id, url, status: 'SKIPPED_TOO_OLD' },
                    update: { status: 'SKIPPED_TOO_OLD' }
                  });
                } catch (e) {}
                continue;
              } else {
                allArticlesOnPageTooOld = false;
              }
            } else {
              allArticlesOnPageTooOld = false;
            }
          }

          const history = await this.prisma.ztteam_crawl_history.findUnique({
            where: { source_id_url: { source_id: source.id, url } }
          });

          const isAlreadyProcessed = history && (
            history.status === 'SUCCESS' ||
            history.status.startsWith('SKIPPED') ||
            history.status === 'FAILED'
          );

          if (!isAlreadyProcessed) {
            unCrawledOnThisPage.push(url);
          }
        }

        if (isAgeRestricted && allArticlesOnPageTooOld && pageArticles.length > 0) {
          this.logger.log(`[Trang ${p}] Tất cả bài viết trên trang (${source.source_url}) đều đã cũ hơn ${maxArticleAgeDays} ngày. Dừng quét sâu các trang tiếp theo.`);
          break;
        }

        if (unCrawledOnThisPage.length > 0) {
          this.logger.log(`[Trang ${p}] Phát hiện ${unCrawledOnThisPage.length} bài viết MỚI chưa cào từ ${source.source_url}.`);
          urlsToFetch.push(...unCrawledOnThisPage);
          if (urlsToFetch.length >= maxArticlesPerCycle) {
            break;
          }
        } else {
          this.logger.log(`[Trang ${p}] Đã cào hết toàn bộ bài viết (${pageArticles.length}/${pageArticles.length} đã có trong lịch sử). Tự động chuyển sang Trang ${p + 1}...`);
        }
      }
    }

    if (urlsToFetch.length === 0) {
      this.logger.warn(`Không tìm thấy bài viết mới nào sau khi quét các trang cho nguồn ${source.source_url}`);
      await this.ztteam_markSourceSyncTime(source.id);
      return;
    }

    /** Mark sync time immediately to lock the crawl interval (e.g. 6 hours) */
    await this.ztteam_markSourceSyncTime(source.id);

    /** 2. Fetch data for un-crawled URLs: Batch size configured in extract_rules_json (default 3) */
    let processedCount = 0;
    let attemptCount = 0;

    for (const url of urlsToFetch) {
      if (attemptCount >= maxArticlesPerCycle) {
        break;
      }

      /** Kiểm tra thời gian thực: Nếu người dùng đã gạt TẮT nguồn này, dừng ngay lập tức */
      const freshSource = await this.prisma.ztteam_crawl_sources.findUnique({
        where: { id: source.id },
        select: { enabled: true }
      });
      if (!freshSource || !freshSource.enabled) {
        this.logger.log(`Source ${source.id} was toggled OFF by user. Stopping crawl loop immediately.`);
        break;
      }

      try {
        /** Check history: Skip already successful, permanently skipped, or previously failed articles */
        const history = await this.prisma.ztteam_crawl_history.findUnique({
          where: { source_id_url: { source_id: source.id, url } }
        });

        if (history && (history.status === 'SUCCESS' || history.status.startsWith('SKIPPED') || history.status === 'FAILED')) {
          continue;
        }

        /** Call full automated pipeline: Crawl clean story -> 2K Featured Image -> WordPress + 2K Featured Image -> Queue Fanpage (luân phiên Least-Loaded) */
        let keepContentImages = false;
        try {
          const rules = JSON.parse(source.extract_rules_json || '{}');
          keepContentImages = Boolean(rules.keepContentImages);
        } catch (e) {}

        const result = await this.crawlerService.ztteam_crawlAndPublishStory({
          sourceId: source.id,
          sourceUrl: url,
          targetSiteId: source.target_site_id,
          sourceCategory: source.source_category,
          keepContentImages,
        });

        await this.prisma.ztteam_crawl_history.upsert({
          where: { source_id_url: { source_id: source.id, url } },
          create: { source_id: source.id, url, title: result.title, status: 'SUCCESS' },
          update: { title: result.title, status: 'SUCCESS' }
        });

        this.logger.log(`Successfully processed story: "${result.title}" -> WP: ${result.wpPostUrl} | Fanpage Ready: ${result.imageId || 'N/A'}`);
        processedCount++;
        attemptCount++;
      } catch (err: any) {
        /** ZTTeam: Kiểm tra nếu lỗi do vi phạm cổng kiểm duyệt bài viết */
        const isNotStory = err.message?.includes('[KHÔNG PHẢI STORY]');
        const isTooOld = err.message?.includes('[QUÁ HẠN 5 NGÀY]');
        const isNotArticle = err.message?.includes('Không phải bài viết hợp lệ') ||
                             err.message?.includes('Nội dung không đạt tiêu chuẩn bài viết');

        if (isNotStory || isTooOld || isNotArticle) {
          const skipStatus = isNotStory ? 'SKIPPED_NOT_STORY' : (isTooOld ? 'SKIPPED_TOO_OLD' : 'SKIPPED_NOT_ARTICLE');
          this.logger.log(`[TỰ ĐỘNG BỎ QUA] URL không đáp ứng điều kiện (${skipStatus}): ${url} (${err.message})`);
          try {
            await this.prisma.ztteam_crawl_history.upsert({
              where: { source_id_url: { source_id: source.id, url } },
              create: { source_id: source.id, url, status: skipStatus },
              update: { status: skipStatus }
            });
          } catch (e) {}
          continue; /** Chuyển sang URL tiếp theo, không gửi cảnh báo lỗi Telegram */
        }

        attemptCount++; /** Tăng lượt thử để không bao giờ chạy tràn lan khi lỗi */
        this.logger.error(`Failed to process URL ${url}: ${err.message}`);
        
        let sourceDomain = 'Không rõ';
        try {
          sourceDomain = new URL(source.source_url).hostname;
        } catch (e) {
          sourceDomain = source.source_url;
        }

        let targetWpSite = source.target_site?.wp_url || 'Không rõ';
        let memberEmail = 'N/A';
        if (source.target_site?.owner_user_id) {
          const u = await this.prisma.ztteam_users.findUnique({
            where: { id: source.target_site.owner_user_id },
            select: { email: true }
          });
          if (u) memberEmail = u.email;
        }

        /** Xác định bước lỗi cụ thể */
        let failStep = 'Xử lý luồng cào bài viết tự động';
        const extractedError = ztteam_extractErrorMessage(err);
        const em = extractedError.toLowerCase();
        if (em.includes('không thể lấy nội dung') || em.includes('fetch') || em.includes('không phải bài viết')) {
          failStep = 'Bước 1/4: Thu thập và kiểm duyệt nội dung bài viết từ website nguồn';
        } else if (em.includes('ảnh gốc') || em.includes('tạo ảnh') || em.includes('credit')) {
          failStep = 'Bước 2/4: Tải ảnh gốc dự phòng hoặc tạo ảnh AI 2K';
        } else if (em.includes('wordpress') || em.includes('featured media') || em.includes('tải ảnh lên wp')) {
          failStep = 'Bước 3/4: Đăng bài viết & Featured Media lên Website WordPress đích';
        } else if (em.includes('fanpage') || em.includes('facebook')) {
          failStep = 'Bước 4/4: Chuẩn bị nội dung bài đăng Fanpage Facebook';
        }

        const alertText = this.telegramService.ztteam_formatAlert({
          systemName: `Auto-Crawler (${sourceDomain})`,
          targetSite: targetWpSite,
          sourceUrl: url,
          step: failStep,
          rawError: extractedError,
          nextAction: 'Hệ thống đã tự động BỎ QUA bài viết này để tiếp tục cào các bài tiếp theo, không lặp lại.',
          memberEmail,
        });

        this.telegramService.ztteam_sendMessage(alertText).catch(() => {});
        
        try {
          await this.prisma.ztteam_crawl_history.upsert({
            where: { source_id_url: { source_id: source.id, url } },
            create: { source_id: source.id, url, status: 'SKIPPED_FAILED' },
            update: { status: 'SKIPPED_FAILED' }
          });
        } catch (e) {
          /** Ignore upsert error */
        }

        /** Circuit breaker: Chỉ ngắt vòng lặp khi WordPress đích gặp lỗi xác thực nghiêm trọng (401/unauthorized từ WordPress) */
        const errMsgLower = (err.message || '').toLowerCase();
        const isWpAuthError = (errMsgLower.includes('wordpress') || errMsgLower.includes('rest_cannot_create') || errMsgLower.includes('application password') || errMsgLower.includes('wp-json')) &&
                              (errMsgLower.includes('401') || errMsgLower.includes('unauthorized') || errMsgLower.includes('forbidden'));
        if (isWpAuthError) {
          this.logger.error(`Circuit breaker triggered: WordPress auth error (${err.message}). Aborting remaining URLs to protect API quota.`);
          break;
        }
      }
    }
  }

  /** Update SYNC_CHECK record to mark the last time we checked this source */
  private async ztteam_markSourceSyncTime(sourceId: string): Promise<void> {
    try {
      const syncUrl = 'SYNC_CHECK';
      await this.prisma.ztteam_crawl_history.deleteMany({
        where: { source_id: sourceId, url: syncUrl }
      });
      await this.prisma.ztteam_crawl_history.create({
        data: { source_id: sourceId, url: syncUrl, status: 'SYNC' }
      });
    } catch (e: any) {
      this.logger.warn(`Could not update SYNC_CHECK for source ${sourceId}: ${e.message}`);
    }
  }
}
