/**
 * ZTTeam: Chọn URL ảnh đại diện Fanpage để HIỂN THỊ.
 *
 * Link CDN của Facebook (scontent-*.fbcdn.net) có chữ ký hết hạn (tham số `oe=`), sau vài ngày trả về 403
 * => ảnh đại diện Page không hiển thị (sự cố 01/12/2026: 129/134 Page).
 * Khi gặp link CDN, dùng link Graph cố định `graph.facebook.com/{id}/picture` (luôn redirect tới ảnh hiện tại).
 * Không sửa dữ liệu trong DB vì `branding_avatar_url` còn được dùng làm cờ "đã có ảnh branding".
 */
export function ztteam_isExpiringFbCdnUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  return /fbcdn\.net|[?&]oe=[0-9A-Fa-f]+/.test(url);
}

export function ztteam_fbGraphAvatarUrl(fbPageId: string | null | undefined): string | null {
  return fbPageId ? `https://graph.facebook.com/${fbPageId}/picture?type=large` : null;
}

export function ztteam_resolvePageAvatar(page: {
  fb_page_id?: string | null;
  avatar?: string | null;
  branding_avatar_url?: string | null;
}): string | null {
  const candidates = [page.branding_avatar_url, page.avatar];
  for (const url of candidates) {
    if (!url) continue;
    if (ztteam_isExpiringFbCdnUrl(url)) {
      const graphUrl = ztteam_fbGraphAvatarUrl(page.fb_page_id);
      if (graphUrl) return graphUrl;
      continue;
    }
    return url;
  }
  return ztteam_fbGraphAvatarUrl(page.fb_page_id);
}
