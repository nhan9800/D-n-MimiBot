'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSpotifyResolver, parseSpotifyUrl, normalizeTrack } = require('../spotifySource');

test('Spotify parser chỉ nhận track/album/playlist hợp lệ và canonical HTTPS', () => {
    assert.deepEqual(parseSpotifyUrl('https://open.spotify.com/track/1234567890?si=abc'), {
        type: 'track', id: '1234567890', url: 'https://open.spotify.com/track/1234567890'
    });
    assert.equal(parseSpotifyUrl('https://spotify.com.evil.test/track/1234567890'), null);
    assert.equal(parseSpotifyUrl('http://open.spotify.com:443/track/1234567890'), null);
    assert.equal(parseSpotifyUrl('https://open.spotify.com/track/short'), null);
});

test('Spotify resolver lấy token một lần, lấy metadata track và ánh xạ truy vấn phát', async () => {
    const calls = [];
    const fetchImpl = async (url, options) => {
        calls.push({ url, options });
        if (url.endsWith('/api/token')) return { ok: true, json: async () => ({ access_token: 'test-token', expires_in: 3600 }) };
        return { ok: true, json: async () => ({ id: '1234567890', name: 'Bài thử', duration_ms: 194000,
            artists: [{ name: 'Nghệ sĩ' }], album: { images: [{ url: 'https://img.example/cover.jpg' }] },
            external_urls: { spotify: 'https://open.spotify.com/track/1234567890' } }) };
    };
    const resolver = createSpotifyResolver({ clientId: 'client', clientSecret: 'secret', fetchImpl });
    const first = await resolver.getTrack('https://open.spotify.com/track/1234567890');
    const second = await resolver.getTrack('https://open.spotify.com/track/1234567890');
    assert.equal(first.title, 'Bài thử');
    assert.equal(first.author, 'Nghệ sĩ');
    assert.equal(first.duration, 194);
    assert.equal(first.playableQuery, 'Nghệ sĩ Bài thử');
    assert.deepEqual(second, first);
    assert.equal(calls.filter(call => call.url.endsWith('/api/token')).length, 1);
    assert.match(calls[1].url, /\/v1\/tracks\/1234567890$/);
    assert.equal(calls[1].options.headers.Authorization, 'Bearer test-token');
});

test('Spotify resolver gộp các lượt xin token đồng thời', async () => {
    const calls = [];
    let releaseToken;
    const tokenReady = new Promise(resolve => { releaseToken = resolve; });
    const fetchImpl = async (url) => {
        calls.push(url);
        if (url.endsWith('/api/token')) {
            await tokenReady;
            return { ok: true, json: async () => ({ access_token: 'shared-token', expires_in: 3600 }) };
        }
        return { ok: true, json: async () => ({ id: '1234567890', name: 'Bài thử', artists: [] }) };
    };
    const resolver = createSpotifyResolver({ clientId: 'client', clientSecret: 'secret', fetchImpl });
    const first = resolver.getTrack('https://open.spotify.com/track/1234567890');
    const second = resolver.search('Bài thử');
    await Promise.resolve();
    assert.equal(calls.filter(url => url.endsWith('/api/token')).length, 1);
    releaseToken();
    await Promise.all([first, second]);
    assert.equal(calls.filter(url => url.endsWith('/api/token')).length, 1);
});

test('Spotify resolver chưa có settings thì không gọi mạng và trả trạng thái chưa cấu hình', async () => {
    let calls = 0;
    const resolver = createSpotifyResolver({ clientId: '', clientSecret: '', fetchImpl: async () => { calls++; } });
    assert.equal(resolver.isConfigured(), false);
    assert.equal(await resolver.getTrack('https://open.spotify.com/track/1234567890'), null);
    assert.deepEqual(await resolver.search('Bài thử'), []);
    assert.equal(calls, 0);
});

test('Spotify resolver tạm ngưng API sau lỗi quyền để truy vấn sau rơi nhanh về SoundCloud', async () => {
    const calls = [];
    const resolver = createSpotifyResolver({
        clientId: 'client', clientSecret: 'secret', failureCooldownMs: 60_000,
        fetchImpl: async (url) => {
            calls.push(url);
            if (url.endsWith('/api/token')) return { ok: true, json: async () => ({ access_token: 'test-token', expires_in: 3600 }) };
            return { ok: false, status: 403, json: async () => ({}) };
        }
    });
    await assert.rejects(resolver.search('Bài đầu'), /HTTP 403/);
    assert.deepEqual(await resolver.search('Bài sau'), []);
    assert.equal(calls.filter(url => url.endsWith('/api/token')).length, 1);
    assert.equal(calls.filter(url => url.includes('/v1/search')).length, 1);
});

test('Spotify track metadata loại bỏ dữ liệu rỗng nhưng giữ link nguồn', () => {
    assert.deepEqual(normalizeTrack({ id: '1234567890', name: 'Bài thử', artists: [], duration_ms: 0 }, 'https://open.spotify.com/track/1234567890'), {
        spotifyId: '1234567890', title: 'Bài thử', author: null, artists: [], duration: 0,
        thumbnail: null, source: 'Spotify', url: 'https://open.spotify.com/track/1234567890', playableQuery: 'Bài thử'
    });
});
