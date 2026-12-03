/**
 * 支付回调地址（notify_url）的生产可用性判定，仅供启动期配置校验使用。
 *
 * 存在的理由：本地联调习惯用 localtunnel / ngrok / cloudflared 之类的隧道域名打通
 * 微信回调，这类地址一旦被原样带进生产，表现为「用户付款成功、平台永远收不到通知」：
 * 微信在重试策略耗尽后不再投递，而订单一直停在未支付，是最迟暴露、最难追回的一类事故。
 * 因此必须在启动期就拦下来，而不是等上线后的第一笔真实支付去发现。
 *
 * 只做「能不能被微信访问到」的判断，不判断证书、备案与路由后缀：
 * 路由后缀由各链路自己校验（例如 C 端订单必须是 /api/club/payments/wechat/callback）。
 */

/** 本机 / 回环地址：微信侧永远访问不到 */
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1']);

/** 常见临时隧道域名后缀：重启或超时即失效，不能作为生产回调入口 */
const TUNNEL_DOMAIN_SUFFIXES = [
  '.loca.lt',
  '.localtunnel.me',
  '.ngrok.io',
  '.ngrok-free.app',
  '.ngrok-free.dev',
  '.trycloudflare.com',
  '.serveo.net',
];

/**
 * 返回回调地址不可用于生产的原因；可用于生产时返回 null。
 *
 * 文案直接拼进启动报错，因此要能让人一眼看出「错在哪、怎么改」。
 */
export function findNotifyUrlProblem(url: string): string | null {
  if (!url || !url.startsWith('https://') || url.includes('yourdomain.com')) {
    return '必须是可访问的 HTTPS 正式地址';
  }

  let hostname = '';
  try {
    hostname = new URL(url).hostname;
  } catch {
    return '必须是可访问的 HTTPS 正式地址（地址无法解析）';
  }

  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    LOCAL_HOSTNAMES.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local')
  ) {
    return `必须使用公网域名（当前指向本机/内网 ${host}，微信服务器无法访问）`;
  }
  if (
    TUNNEL_DOMAIN_SUFFIXES.some(
      (suffix) => host === suffix.slice(1) || host.endsWith(suffix),
    )
  ) {
    return `必须使用公网域名（当前为临时隧道 ${host}，重启即失效，微信重试耗尽后不再投递）`;
  }

  return null;
}
