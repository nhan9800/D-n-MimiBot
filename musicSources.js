'use strict';

// yt-dlp có thể mở URL và playlist ngoài mạng công khai. Chỉ nhận trang nguồn
// được bot hỗ trợ, không nhận link máy nội bộ hoặc file tùy ý.
const MUSIC_HOSTS = Object.freeze([
    'spotify.com', 'soundcloud.com', 'snd.sc'
]);

function validateMusicUrl(input) {
    let url;
    try { url = new URL(String(input).trim()); } catch { throw new Error('Link nhạc không hợp lệ.'); }
    const host = url.hostname.toLowerCase();
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port ||
        !MUSIC_HOSTS.some(domain => host === domain || host.endsWith('.' + domain))) {
        throw new Error('Hãy dùng link Spotify hoặc SoundCloud. Link YouTube đã được tắt, link máy nội bộ và nguồn tùy ý không được hỗ trợ.');
    }
    url.protocol = 'https:';
    return url.href;
}

module.exports = { validateMusicUrl, MUSIC_HOSTS };
