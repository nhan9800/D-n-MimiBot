'use strict';

const SPOTIFY_HOSTS = new Set(['spotify.com', 'www.spotify.com', 'open.spotify.com', 'play.spotify.com']);
const SPOTIFY_URL_REGEX = /^https?:\/\/(?:open\.|www\.)?spotify\.com\//i;

function parseSpotifyUrl(input) {
    let url;
    try { url = new URL(String(input || '').trim()); } catch { return null; }
    const host = url.hostname.toLowerCase();
    if (!SPOTIFY_HOSTS.has(host) || !['http:', 'https:'].includes(url.protocol)
        || url.username || url.password || url.port) return null;
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 2 || !['track', 'album', 'playlist'].includes(parts[0])) return null;
    const id = parts[1].trim();
    if (!/^[A-Za-z0-9]{10,80}$/.test(id)) return null;
    return { type: parts[0], id, url: `https://open.spotify.com/${parts[0]}/${id}` };
}

function normalizeTrack(item, fallbackUrl = null) {
    if (!item || typeof item !== 'object' || !item.name) return null;
    const artists = Array.isArray(item.artists)
        ? item.artists.map(artist => String(artist?.name || '').trim()).filter(Boolean)
        : [];
    const image = item.album?.images?.find(entry => entry?.url)?.url || null;
    const url = item.external_urls?.spotify || fallbackUrl
        || (item.id ? `https://open.spotify.com/track/${item.id}` : null);
    return {
        spotifyId: item.id || null,
        title: String(item.name).trim(),
        author: artists.join(', ') || null,
        artists,
        duration: Math.max(0, Math.round(Number(item.duration_ms || 0) / 1000)),
        thumbnail: image,
        source: 'Spotify',
        url,
        playableQuery: [artists.join(' '), item.name].filter(Boolean).join(' ').slice(0, 180)
    };
}

function createSpotifyResolver({
    clientId = process.env.SPOTIFY_CLIENT_ID,
    clientSecret = process.env.SPOTIFY_CLIENT_SECRET,
    fetchImpl = globalThis.fetch,
    now = Date.now,
    failureCooldownMs = 30_000
} = {}) {
    const id = String(clientId || '').trim();
    const secret = String(clientSecret || '').trim();
    let token = null;
    let tokenRequest = null;
    let unavailableUntil = 0;

    function rememberFailure(error) {
        if (error?.code === 'SPOTIFY_AUTH_FAILED' || error?.code === 'SPOTIFY_API_FAILED') {
            unavailableUntil = now() + Math.max(1_000, Number(failureCooldownMs) || 30_000);
        }
        return error;
    }

    function isConfigured() {
        return Boolean(id && secret && typeof fetchImpl === 'function');
    }

    function requestSignal(timeoutMs = 8000) {
        return typeof AbortSignal === 'function' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(timeoutMs) : undefined;
    }

    async function requestToken() {
        if (!isConfigured()) return null;
        if (unavailableUntil > now()) return null;
        if (token && token.expiresAt > now() + 30_000) return token.value;
        if (tokenRequest) return tokenRequest;
        const auth = Buffer.from(`${id}:${secret}`, 'utf8').toString('base64');
        tokenRequest = (async () => {
            const response = await fetchImpl('https://accounts.spotify.com/api/token', {
                method: 'POST',
                headers: {
                    Authorization: `Basic ${auth}`,
                    'Content-Type': 'application/x-www-form-urlencoded'
                },
                signal: requestSignal(),
                body: 'grant_type=client_credentials'
            });
            if (!response?.ok) {
                const error = new Error('Spotify không cấp được mã truy cập.');
                error.code = 'SPOTIFY_AUTH_FAILED';
                throw rememberFailure(error);
            }
            const data = await response.json();
            if (!data?.access_token) {
                const error = new Error('Spotify trả về mã truy cập không hợp lệ.');
                error.code = 'SPOTIFY_AUTH_FAILED';
                throw rememberFailure(error);
            }
            token = {
                value: String(data.access_token),
                expiresAt: now() + Math.max(60, Number(data.expires_in) || 3600) * 1000
            };
            return token.value;
        })();
        try {
            return await tokenRequest;
        } finally {
            tokenRequest = null;
        }
    }

    async function api(pathname, params = {}) {
        const accessToken = await requestToken();
        if (!accessToken) return null;
        const url = new URL(`https://api.spotify.com/v1${pathname}`);
        Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, String(value)));
        const response = await fetchImpl(url.href, {
            headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
            signal: requestSignal()
        });
        if (!response?.ok) {
            const error = new Error(`Spotify trả về HTTP ${response?.status || 0}.`);
            error.code = response?.status === 401 ? 'SPOTIFY_AUTH_FAILED' : 'SPOTIFY_API_FAILED';
            throw rememberFailure(error);
        }
        return response.json();
    }

    async function getTrack(input) {
        const parsed = parseSpotifyUrl(input);
        if (!parsed || parsed.type !== 'track') return null;
        const data = await api(`/tracks/${encodeURIComponent(parsed.id)}`);
        return normalizeTrack(data, parsed.url);
    }

    async function search(query, limit = 5) {
        const text = String(query || '').trim();
        if (!text) return [];
        const data = await api('/search', { q: text.slice(0, 180), type: 'track', limit: Math.min(10, Math.max(1, limit)) });
        return Array.isArray(data?.tracks?.items)
            ? data.tracks.items.map(item => normalizeTrack(item)).filter(Boolean)
            : [];
    }

    return Object.freeze({ isConfigured, getTrack, search, parseSpotifyUrl });
}

module.exports = { createSpotifyResolver, parseSpotifyUrl, normalizeTrack, SPOTIFY_URL_REGEX };
