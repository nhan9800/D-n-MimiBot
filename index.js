const {
    Client, GatewayIntentBits, ChannelType, PermissionFlagsBits,
    SlashCommandBuilder, REST, Routes, EmbedBuilder, ActionRowBuilder,
    ButtonBuilder, ButtonStyle, AttachmentBuilder, ModalBuilder, TextInputBuilder, TextInputStyle,
    Partials, StringSelectMenuBuilder, StringSelectMenuOptionBuilder,
    ContainerBuilder, TextDisplayBuilder, SectionBuilder, SeparatorBuilder, ThumbnailBuilder, MessageFlags,
    MediaGalleryBuilder, MediaGalleryItemBuilder, MessageType
} = require('discord.js');
// Polyfill for removed SeparatorSpacingSize
const SeparatorSpacingSize = { Small: 1, Medium: 1, Large: 2 };

const fs = require('fs');
const path = require('path');

// Đọc .env ở local; biến môi trường hosting được Node ưu tiên giữ nguyên.
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) process.loadEnvFile(envPath);

// [CI/CD] Lắng nghe tín hiệu Restart từ GitHub Actions để tự động cập nhật
const triggerFile = path.join(__dirname, 'restart.trigger');
fs.watchFile(triggerFile, { interval: 2000 }, (curr, prev) => {
    if (curr.mtime > prev.mtime || (prev.mtime.getTime() === 0 && curr.mtime.getTime() > 0)) {
        console.log('🔄 Đã nhận tín hiệu cập nhật mã nguồn từ CI/CD (GitHub Actions). Bot sẽ tự động khởi động lại sau 3 giây...');
        setTimeout(() => process.exit(1), 3000);
    }
});

const https = require('https');
const crypto = require('crypto');
const { Readable, pipeline: streamPipeline } = require('stream');
const { spawn } = require('child_process');
const { colors, buildBaseEmbed, generateProgressBar } = require('./uiBuilder');
const { normalizePayload, readMessageEmbed, extractActionRows, installDiscordUi, preserveUi } = require('./discordUi');
const { buildMusicDashboard, buildHelpOverview, buildHelpPage } = require('./communityPanels');
const { buildStandardSetupPanel, isDefaultVerifyMessage, refreshDefaultTicketPanels } = require('./communitySetupPanels');
const { buildBlackjackPayload } = require('./blackjackUi');
const { StartupAudioBuffer, PcmFrameChunker, monitorMusicResource } = require('./musicBuffer');
const { createMediaResolver, createEffectTransitionController } = require('./musicEffectTransition');
const { createDirectAudioCandidate } = require('./musicDirectAudio');
const { createLiveEffectSession } = require('./musicLiveEffects');
const { verifyMusicAudioSample } = require('./musicAudioSample');
const { resolvePlaylist, MAX_MUSIC_QUEUE } = require('./musicPlaylist');
const { handleCategory } = require('./categoryService');
const { handleAnnouncement } = require('./announcementService');
const { notificationChannel, pruneDepartedGuilds, forgetDepartedGuild, setupSafetyChannels, isTrapMessage, createTrapHandler } = require('./serverLifecycle');
const { assignable: selfAssignableRole, buildPresetPanel, setupRolePreset, handlePresetSelect } = require('./rolePresets');
const { purchaseSeeds } = require('./seedPurchase');
const { createMusicSearchCache, applySourcePolicy, chooseSoundcloudResult: rankSoundcloudResult } = require('./musicSearch');
const { createYoutubePoProvider } = require('./youtubePoProvider');
const { installYoutubePo } = require('./scripts/setup-youtube-po');
const { runYoutubePoProbe, youtubeProbeOptions } = require('./youtubePoProbe');
const { createYoutubeCookieSource } = require('./youtubeCookies');
const { createYoutubeCookieVerification } = require('./youtubeCookieVerification');
const { classifyMusicSourceError, selectMusicSourceError } = require('./musicSourceErrors');
const { createYoutubeRequestPolicy, isYoutubeRequest, readYoutubeRequestLimits } = require('./youtubeRequestPolicy');
const { readYoutubeProxy, readYoutubeTimeouts, checkYoutubeProxy, createProxySessionRotator, wrapYtDlp } = require('./youtubeNetwork');
const { readTailscaleConfig, createTailscaleRelay } = require('./tailscaleRelay');
const { resolveYoutubeDirectTrack } = require('./youtubeDirectTrack');
const { runYoutubeLinkCheck, isVerifiedNativeYoutubeGuest } = require('./youtubeLinkCheck');
const { runMusicEffectCheck } = require('./musicEffectCheck');
const youtubeCookieSource = createYoutubeCookieSource({ rootDir: __dirname });
const { buildProfilePayload, buildRankPayload } = require('./profileCard');
const { applyPetDecayRealtime, buildPetEmbed, buildPetComponents, createPetPanelUpdater } = require('./petUi');
const petPanels = createPetPanelUpdater({ getUserData });
const { createMusicPanelWriter } = require('./musicPanelUpdater');
const { startInternalApi } = require('./internalApi');
const { COMMUNITY_EMOJI, provisionCommunityEmojis, installGuildEmojis, getEmojiCoverage, emojiForKey, customProgressBar } = require('./communityEmojis');
const { importEmojiImage, downloadPublicImage } = require('./emojiImport');
const { validateMusicUrl } = require('./musicSources');
const { normalizeTicketState, ticketStateFromPanel, resolveTicketState } = require('./ticketLifecycle');
const { captureTicketTranscript, buildTranscriptFiles, persistTicketTranscript } = require('./ticketTranscript');
const { awardChatXp, VoiceXpTracker, InviteTracker, inviteSnapshot, isNewBoost, voiceEnabled } = require('./communityFeatures');
const { handleCommunityCommand, buildMemberNotice } = require('./communityCommands');
const { createMonthlyLevelService } = require('./monthlyLevels');
const { createInviteEventService } = require('./inviteEvents');
const { findBannedWord } = require('./bannedWordFilter');
const { createConfessionService } = require('./confessionService');
const { readButtonSpecs, buildRows, buildAppendPayload, MAX_BUTTONS_PER_INVOCATION } = require('./ticketPanelService');
const { setupTicket } = require('./ticketSetup');
const { parseDuration, setLongTimeout, clearLongTimeout } = require('./reminderUtils');
const { MusicStore, MAX_ALBUMS_PER_USER, MAX_TRACKS_PER_ALBUM } = require('./musicStore');
const { createDashboardKey, resolveDashboardSecret, DEFAULT_TTL_MS: DASHBOARD_KEY_TTL_MS } = require('./dashboardAuth');
const antiRaid = require('./antiRaid');
antiRaid.setToggleCheck(guildId => getGuildConfig(guildId).antiRaidEnabled !== false);

// Gốc URL website — dùng dựng link Dashboard kèm khoá trong lệnh /dashboard.
const WEB_BASE_URL = (process.env.MIMI_WEB_BASE || 'https://mimibot.id.vn').replace(/\/+$/, '');

// 🎵 Kho lưu trữ nhạc (phiên phát để khôi phục sau restart + Favorites/Album + cấu hình DJ mỗi server).
// Dữ liệu ghi ra các file *.json trong thư mục bot (đã .gitignore + .sftpignore, không commit/deploy đè).
const musicStore = new MusicStore(__dirname);

// Diễn giải mã lỗi của musicStore thành câu tiếng Việt — dùng chung cho cả lệnh
// prefix (mialbum) lẫn lệnh slash (/album) để hai đường không lệch chữ.
function albumCreateErrorText(reason) {
    if (reason === 'exists') return 'Bạn đã có album trùng tên này rồi.';
    if (reason === 'limit_name') return `Bạn đã đạt tối đa ${MAX_ALBUMS_PER_USER} album. Xoá bớt album cũ rồi tạo lại nhé.`;
    return 'Tên album không hợp lệ (không được để trống).';
}

function albumAddErrorText(reason, albumName) {
    if (reason === 'no_album') return `Bạn chưa có album tên **${albumName}**.`;
    if (reason === 'duplicate') return 'Bài này đã có trong album rồi.';
    if (reason === 'limit_tracks') return `Album **${albumName}** đã đầy (tối đa ${MAX_TRACKS_PER_ALBUM} bài).`;
    return 'Bài hát không hợp lệ.';
}

// -----------------------------------------------------------------
// 🕐 HELPER MÚI GIỜ VIỆT NAM CỐ ĐỊNH (UTC+7)
// -----------------------------------------------------------------
const VN_OFFSET = 7;

function nowVN() { return new Date(Date.now() + VN_OFFSET * 3_600_000); }

function toDateStringVN() {
    const d = nowVN();
    return `${d.getUTCFullYear()}-${d.getUTCMonth()}-${d.getUTCDate()}`;
}

function formatTimeVN(dateOrMs) {
    const ts = dateOrMs instanceof Date ? dateOrMs.getTime() : Number(dateOrMs);
    const d = new Date(ts + VN_OFFSET * 3_600_000);
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    const ss = String(d.getUTCSeconds()).padStart(2, '0');
    const DD = String(d.getUTCDate()).padStart(2, '0');
    const MM = String(d.getUTCMonth() + 1).padStart(2, '0');
    const YYYY = d.getUTCFullYear();
    return `${hh}:${mm}:${ss} ${DD}/${MM}/${YYYY}`;
}

// -----------------------------------------------------------------
// 👑 HẰNG SỐ ĐẶC BIỆT
// -----------------------------------------------------------------
const OWNER_ID = /^\d{17,20}$/.test(process.env.MIMI_OWNER_ID || '') ? process.env.MIMI_OWNER_ID : '1143387904064888942';  // ID duy nhất có quyền quản lý xu đặc biệt
function isBotOwner(userId) {
    const owner = client.application?.owner;
    return userId === OWNER_ID || owner?.id === userId || Boolean(owner?.members?.has?.(userId));
}

// 🎉 Biến lưu Sự Kiện Liên Server đang hoạt động
let activeSystemEvent = null;
const MAX_BALANCE = 999_999_999_999;    // Giới hạn xu tối đa (dùng khi Owner bật chế độ Test)
const HOME_GUILD_ID = /^\d{17,20}$/.test(process.env.MIMI_HOME_GUILD_ID || '') ? process.env.MIMI_HOME_GUILD_ID : '1517068246493429852'; // Server hỗ trợ
const SUPPORT_LINK = process.env.DISCORD_SUPPORT_URL || 'https://discord.gg/gBUHY3qph2';

// -----------------------------------------------------------------
// ⏰ HỆ THỐNG ĐẶT LỊCH NHẮC NHỞ (REMINDERS PERSISTENCE)
// -----------------------------------------------------------------
const remindersPath = path.join(__dirname, 'reminders.json');
let reminders = [];

function loadReminders() {
    try {
        if (fs.existsSync(remindersPath)) {
            const data = fs.readFileSync(remindersPath, 'utf8');
            reminders = JSON.parse(data);
            if (!Array.isArray(reminders)) throw new Error('Kho nhắc nhở phải là danh sách.');
        } else {
            reminders = [];
            fs.writeFileSync(remindersPath, JSON.stringify(reminders, null, 2));
        }
    } catch (e) {
        throw new Error('Không đọc được reminders.json. Hãy sửa hoặc khôi phục bản sao lưu trước khi khởi động bot; file hiện tại được giữ nguyên.');
    }
}

function saveReminders() {
    try {
        const temporary = remindersPath + '.tmp';
        fs.writeFileSync(temporary, JSON.stringify(reminders, null, 2));
        fs.renameSync(temporary, remindersPath);
    } catch (e) {
        console.error('❌ Lỗi lưu reminders.json:', e);
    }
}

loadReminders();

const activeReminderTimeouts = new Map();


function scheduleReminder(rem) {
    if (activeReminderTimeouts.has(rem.id)) {
        clearLongTimeout(activeReminderTimeouts.get(rem.id));
        activeReminderTimeouts.delete(rem.id);
    }

    if (!Number.isFinite(Number(rem.remindAt))) return;
    const timer = setLongTimeout(async () => {
        activeReminderTimeouts.delete(rem.id);
        reminders = reminders.filter(r => r.id !== rem.id);
        saveReminders();

        try {
            const channel = rem.channelId ? await client.channels.fetch(rem.channelId).catch(() => null) : null;
            const user = await client.users.fetch(rem.userId).catch(() => null);

            const remindEmbed = new EmbedBuilder()
                .setColor('#F1C40F')
                .setTitle('⏰ NHẮC NHỞ HẸN GIỜ!')
                .setDescription(
                    `👋 Chào ${user ? `<@${rem.userId}>` : 'bạn'}!\n\n` +
                    `📝 **Nội dung:**\n> ${rem.content}\n\n` +
                    `⏱️ *Được tạo lúc:* <t:${Math.floor(rem.createdAt / 1000)}:R>`
                )
                .setFooter({ text: `ID nhắc nhở: ${rem.id}` })
                .setTimestamp();

            if (channel) {
                await channel.send({ content: `<@${rem.userId}> ⏰ **Bạn có một nhắc nhở!**`, embeds: [remindEmbed], allowedMentions: { parse: [], users: [rem.userId] } }).catch(async () => {
                    if (user) await user.send({ embeds: [remindEmbed] }).catch(() => null);
                });
            } else if (user) {
                await user.send({ embeds: [remindEmbed] }).catch(() => null);
            }
        } catch (err) {
            console.error(`❌ [Reminder] Lỗi gửi nhắc nhở ${rem.id}:`, err.message);
        }
    }, Number(rem.remindAt));

    activeReminderTimeouts.set(rem.id, timer);
}

function initReminders() {
    loadReminders();
    for (const rem of reminders) {
        scheduleReminder(rem);
    }
    console.log(`⏰ [Reminder] Đã nạp và kích hoạt ${reminders.length} nhắc nhở.`);
}

// -----------------------------------------------------------------
// 🚫 HỆ THỐNG BAN MINIGAME CHO OWNER
// -----------------------------------------------------------------
function isMinigameBanned(userId) {
    if (!userId || typeof economyData === 'undefined' || !economyData) return null;
    const data = economyData[userId];
    if (data && data.minigameBan && data.minigameBan.banned) {
        if (data.minigameBan.expiresAt && Date.now() > data.minigameBan.expiresAt) {
            const banGuildId = data.minigameBan.guildId || null;
            delete data.minigameBan;
            saveEconomy();
            sendMinigameBanNotice(userId, false, '', client.user, 'Hệ thống Mimi', null, null, banGuildId).catch(() => null);
            return null;
        }
        return data.minigameBan;
    }
    return null;
}

function formatBanMessage(banInfo) {
    let msg = `🚨 **BẠN ĐÃ BỊ CẤM THAM GIA MINIGAME & TÍNH NĂNG KINH TẾ!**\n📌 **Lý do:** ${banInfo.reason || 'Vi phạm quy định'}\n⏱️ **Thời điểm cấm:** <t:${Math.floor((banInfo.bannedAt || Date.now()) / 1000)}:f>`;
    if (banInfo.banLevel) {
        msg += `\n🔢 **Cấp độ vi phạm trong tháng:** Lần **${banInfo.banLevel}/10**`;
    }
    if (banInfo.expiresAt) {
        msg += `\n⏳ **Hết hạn lúc:** <t:${Math.floor(banInfo.expiresAt / 1000)}:f> (Còn lại: <t:${Math.floor(banInfo.expiresAt / 1000)}:R>)`;
    } else {
        msg += `\n⏳ **Hết hạn lúc:** ❌ Vĩnh viễn (Đã vi phạm đủ 10 lần trong tháng hoặc bị khóa vĩnh viễn)`;
    }
    msg += `\n💌 *Lưu ý: Lịch sử ban sẽ tự động làm mới về 0 vào ngày 1 hàng tháng.*`;
    return msg;
}

async function sendMinigameBanNotice(targetId, isBan, reason, authorUser, guildName, expiresAt = null, banCount = null, guildId = null) {
    try {
        const userObj = await client.users.fetch(targetId).catch(() => null);
        const targetGuild = guildId
            ? client.guilds.cache.get(guildId)
            : [...client.guilds.cache.values()].find(guild => guild.name === guildName);

        let desc = '';
        if (isBan) {
            const countStr = banCount ? `\n🔢 **Lần vi phạm trong tháng:** Lần **${banCount}/10**` : '';
            desc = `Chào **${userObj?.username || targetId}**, \n\nTài khoản của bạn đã bị **khóa quyền tham gia** các hoạt động kinh tế, minigame và giải trí trên hệ thống **MIMI BOT**.\n\n` +
                   `🏢 **Máy chủ:** ${guildName || 'Hệ thống Mimi'}\n` +
                   `📌 **Lý do cấm:** \`${reason || 'Vi phạm quy định giải trí'}\`` +
                   countStr + `\n` +
                   `👮 **Người thực hiện:** ${authorUser ? `${authorUser.username} (\`${authorUser.id}\`)` : 'Hệ thống Mimi'}\n` +
                   `⏱️ **Thời điểm khóa:** <t:${Math.floor(Date.now() / 1000)}:F>\n`;
            if (expiresAt) {
                desc += `⏳ **Hết hạn lúc:** <t:${Math.floor(expiresAt / 1000)}:F> (Thời hạn: <t:${Math.floor(expiresAt / 1000)}:R>)\n\n`;
            } else {
                desc += `⏳ **Hết hạn lúc:** ❌ **VĨNH VIỄN** ${banCount >= 10 ? '(Đã vi phạm 10 lần trong tháng)' : ''}\n\n`;
            }
            desc += `⚠️ *Hệ thống áp dụng cấm theo cấp bậc lũy tiến (Lần 1: 1 ngày, Lần 2: 2 ngày, Lần 3: 3 ngày... Lần 10: Vĩnh viễn). Lịch sử số lần ban sẽ tự động reset về 0 vào ngày 1 hàng tháng.*`;
        } else {
            const uData = getUserData(targetId);
            const curCount = uData?.banHistory?.count || 0;
            desc = `Chào **${userObj?.username || targetId}**, \n\nTài khoản của bạn đã được **gỡ bỏ lệnh cấm** tính năng minigame & kinh tế trên hệ thống **MIMI BOT**.\n\n` +
                   `🏢 **Máy chủ:** ${guildName || 'Hệ thống Mimi'}\n` +
                   `👮 **Người thực hiện:** ${authorUser ? `${authorUser.username} (\`${authorUser.id}\`)` : 'Ban Quản Trị'}\n` +
                   `⏱️ **Thời điểm:** <t:${Math.floor(Date.now() / 1000)}:F>\n` +
                   (curCount > 0 ? `📊 **Lịch sử vi phạm tháng này:** ${curCount}/10 lần (Nếu vi phạm lần sau sẽ tính tiếp cấp bậc +1).\n\n` : '\n') +
                   `🎉 *Bạn hiện đã có thể tiếp tục tham gia cày cuốc, chơi minigame, nông trại và các hoạt động giải trí bình thường!*`;
        }

        const embed = new EmbedBuilder()
            .setColor(isBan ? '#E74C3C' : '#2ECC71')
            .setTitle(isBan ? '🚨 THÔNG BÁO KHÓA TÍNH NĂNG MINIGAME & KINH TẾ' : '🎉 THÔNG BÁO GỠ LỆNH CẤM MINIGAME & KINH TẾ')
            .setDescription(desc)
            .setTimestamp();

        if (userObj) await userObj.send({ embeds: [embed] }).catch(() => null);
        const alertChannel = await ensureGuildAlertChannel(targetGuild);
        if (alertChannel) await alertChannel.send({ embeds: [embed], allowedMentions: { parse: [] } }).catch(() => null);
    } catch (err) {
        console.error('Lỗi khi gửi DM báo ban/unban:', err.message);
    }
}

function applyMinigameBan(userId, reason, customDurationMs = null, authorUser = null, guildName = null, guildId = null) {
    if (!userId) return null;
    const uData = getUserData(userId);
    const now = Date.now();
    const nowVN = new Date(now + 7 * 3600 * 1000);
    const monthKey = `${nowVN.getUTCFullYear()}-${String(nowVN.getUTCMonth() + 1).padStart(2, '0')}`;

    if (!uData.banHistory || uData.banHistory.monthKey !== monthKey) {
        uData.banHistory = {
            monthKey: monthKey,
            count: 0
        };
    }

    // Tăng số lần ban trong tháng (kể cả ban tay hay auto-ban đều +1)
    uData.banHistory.count = (uData.banHistory.count || 0) + 1;
    const banCount = uData.banHistory.count;

    let durationMs = null;
    let isPermanent = false;

    // 1 tháng bị ban 10 lần là ban vĩnh viễn
    if (banCount >= 10) {
        isPermanent = true;
        durationMs = null;
    } else if (customDurationMs !== null && customDurationMs !== undefined) {
        durationMs = customDurationMs;
    } else {
        // Cấp bậc +1: Lần 1 = 1 ngày, Lần 2 = 2 ngày, Lần 3 = 3 ngày... lần n = n ngày
        durationMs = banCount * 24 * 60 * 60 * 1000;
    }

    const expiresAt = (isPermanent || durationMs === null) ? null : now + durationMs;

    uData.minigameBan = {
        banned: true,
        reason: reason || 'Vi phạm quy định giải trí',
        bannedAt: now,
        bannedBy: authorUser ? authorUser.id : client.user.id,
        expiresAt: expiresAt,
        banLevel: banCount,
        isPermanent: isPermanent,
        guildId: guildId || null
    };

    saveEconomy();

    sendMinigameBanNotice(userId, true, uData.minigameBan.reason, authorUser || client.user, guildName || 'Hệ thống Mimi', expiresAt, banCount, guildId).catch(() => null);

    return {
        banCount,
        durationMs,
        expiresAt,
        isPermanent
    };
}

const configPath = path.join(__dirname, 'config.json');
let config = {};

try {
    if (fs.existsSync(configPath)) {
        config = require(configPath);
        if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Cấu hình phải là object.');
        if (config.guilds !== undefined && (!config.guilds || typeof config.guilds !== 'object' || Array.isArray(config.guilds))) throw new Error('Cấu hình guild phải là object.');
    } else {
        config = { token: "", clientId: "", guilds: {}, lastUpdateAnnounced: "" };
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    }
} catch (e) {
    console.error("❌ Không thể đọc file config.json; giữ nguyên file và dừng khởi động.");
    throw new Error('Không đọc được config.json. Hãy khôi phục bản sao lưu trước khi khởi động; không ghi đè dữ liệu cũ.');
}

if (!config.guilds) config.guilds = {};
const botToken = String(process.env.DISCORD_TOKEN || config.token || '').trim();
const botClientId = String(process.env.DISCORD_CLIENT_ID || config.clientId || '').trim();
if (!botToken) {
    console.error('❌ Chưa cấu hình DISCORD_TOKEN trong .env/panel hoặc token trong config.json.');
    process.exit(1);
}

const ticketTimeouts = new Map();
const ticketCloseJobs = new Map();
const buttonCooldowns = new Map();
const spamTracker = new Map();

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds, 
        GatewayIntentBits.GuildMembers, 
        GatewayIntentBits.GuildMessages, 
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.GuildModeration,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildInvites,
        GatewayIntentBits.DirectMessages
    ],
    partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User]
});
// Áp dụng giao diện cộng đồng cho mọi đường gửi, kể cả các tính năng cũ.
installDiscordUi(require('discord.js'), client);

// Nếu Client (là 1 EventEmitter) tự phát ra sự kiện 'error' mà KHÔNG có ai lắng nghe,
// Node.js sẽ throw ngay lập tức (hành vi đặc biệt riêng của sự kiện 'error' trong EventEmitter).
// Gắn 2 listener này để chặn đứng khả năng đó — chỉ log ra console, không crash bot.
client.on('error', (err) => {
    if (err?.code === 10062 || err?.code === 40060 || err?.code === 'GuildMembersTimeout' || err?.rawError?.code === 10062) return;
    console.error('❌ [Discord Client Error]', err);
});
client.on('shardError', (err) => console.error('❌ [Discord Shard Error]', err));

// -----------------------------------------------------------------
// 🛡️ BẮT LỖI TOÀN CỤC — QUAN TRỌNG
// Node.js (từ bản 15+) sẽ TỰ THOÁT TOÀN BỘ TIẾN TRÌNH nếu có 1 Promise bị
// reject mà không ai .catch() (unhandledRejection), hoặc 1 lỗi throw ra ngoài
// mọi try/catch (uncaughtException). Thêm 2 handler dưới đây để bot chỉ log
// lỗi ra console và tiếp tục chạy, thay vì sập toàn bộ vì 1 lệnh bị lỗi.
// -----------------------------------------------------------------
process.on('unhandledRejection', (reason) => {
    console.error('❌ [Unhandled Rejection] Có Promise bị lỗi mà không được xử lý:', reason);
});
process.on('uncaughtException', (err) => {
    console.error('❌ [Uncaught Exception] Có lỗi thoát ra ngoài try/catch:', err);
    // VibeHost thường có lỗi mạng 522 (Cloudflare Timeout) làm hỏng tiến trình socket.
    // Nếu để tiến trình sống thoi thóp, bot sẽ "mất mạng" mãi mãi. Ta phải ÉP THOÁT
    // để Pterodactyl Panel tự động khởi động lại bot (Auto Restart).
    console.error('⚠️ [FATAL] Bot sẽ thoát sau 3 giây để Panel tự động khởi động lại...');
    setTimeout(() => process.exit(1), 3000);
});

function saveConfig() {
    const tempPath = configPath + '.tmp';
    try {
        fs.writeFileSync(tempPath, JSON.stringify(config, null, 2));
        fs.renameSync(tempPath, configPath);
        return true;
    } catch (e) {
        console.error("❌ Không thể lưu file config.json an toàn:", e);
        return false;
    }
}

function getGuildConfig(guildId) {
    if (!config.guilds) config.guilds = {}; // Đảm bảo object guilds tồn tại
    
    if (!config.guilds[guildId]) {
        // Tạo cấu hình mặc định nếu server chưa được setup
        config.guilds[guildId] = { 
            isSetupCompleted: false, 
            unverifiedRoleId: "", 
            verifiedRoleId: "", 
            verifyChannelId: "",
            isVerifySetup: false,
            verifyDailyMode: false,
            verifyDailyMembers: {},
            attendance: {}, 
            history: {},
            reactionRoles: {},
            feedbackChannelId: "",
            isFeedbackSetup: false,
            prefix: "mi",
            giveawayChannelId: "",
            isGiveawaySetup: false,
            giveaways: {},
            isVoiceRoomSetup: false,
            voiceRoomCategoryId: "",
            voiceRoomTriggerId: "",
            voiceRoomControlChannelId: "",
            voiceRooms: {},
            isModLogSetup: false,
            modLogChannelId: "",
            modHistory: {},
            verifyMissCount: {},
            verifyReminded: {},
            bannedWordsChannelId: "",
            bannedWords: [],
            unverifyOnMute: false,
            donateChannelId: "",
            isTtsSetup: false,
            ttsChannelId: "",
            economyAlertChannelId: ""
        };
        saveConfig(); // Lưu ngay vào file config.json
        console.log(`✅ Đã khởi tạo cấu hình mới cho server: ${guildId}`);
    }
    return config.guilds[guildId];
}

// Kênh nhận cảnh báo kinh tế, ban và Anti-Raid của từng server.
// Kênh được tạo khi phát sinh cảnh báo đầu tiên để không dựng thêm kênh ở
// những server chưa dùng các tính năng này.
const alertChannelJobs = new Map();
async function ensureGuildAlertChannel(guild) {
    if (!guild?.id || !guild.channels?.cache) return null;
    const current = alertChannelJobs.get(guild.id);
    if (current) return current;

    const job = (async () => {
        const settings = getGuildConfig(guild.id);
        let channel = settings.economyAlertChannelId
            ? guild.channels.cache.get(settings.economyAlertChannelId)
            : null;
        if (!channel) {
            channel = guild.channels.cache.find(item => item.type === ChannelType.GuildText && item.name === 'mimi-canh-bao');
        }
        if (!channel && typeof guild.channels.create === 'function') {
            const botId = guild.members?.me?.id || client.user?.id;
            const adminRoles = guild.roles?.cache
                ? [...guild.roles.cache.values()]
                    .filter(role => role.id !== guild.id && !role.managed && role.permissions?.has(PermissionFlagsBits.ManageGuild))
                    .sort((a, b) => b.position - a.position).slice(0, 3)
                : [];
            const permissionOverwrites = [
                { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] }
            ];
            if (botId) permissionOverwrites.push({
                id: botId,
                allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages,
                    PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.ReadMessageHistory]
            });
            if (guild.ownerId) permissionOverwrites.push({
                id: guild.ownerId,
                allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages,
                    PermissionFlagsBits.ReadMessageHistory]
            });
            for (const role of adminRoles) permissionOverwrites.push({
                id: role.id,
                allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages,
                    PermissionFlagsBits.ReadMessageHistory]
            });
            channel = await guild.channels.create({
                name: 'mimi-canh-bao',
                type: ChannelType.GuildText,
                topic: 'Cảnh báo kinh tế, ban và bảo mật do Mimi tự động ghi nhận',
                permissionOverwrites,
                reason: 'Tạo kênh cảnh báo riêng cho Mimi'
            }).catch(err => {
                console.warn(`[AlertChannel] Không tạo được kênh cảnh báo ở server ${guild.id}:`, err.message);
                return null;
            });
        }
        if (channel?.isTextBased?.() && settings.economyAlertChannelId !== channel.id) {
            settings.economyAlertChannelId = channel.id;
            saveConfig();
        }
        return channel?.isTextBased?.() ? channel : null;
    })();
    alertChannelJobs.set(guild.id, job);
    try { return await job; } finally { if (alertChannelJobs.get(guild.id) === job) alertChannelJobs.delete(guild.id); }
}

antiRaid.setAlertSender(async (guild, embed) => {
    const channel = await ensureGuildAlertChannel(guild);
    if (!channel) return;
    await channel.send({ embeds: [embed], allowedMentions: { parse: [] } }).catch(() => null);
});

function getAdminRoleMention(guild) {
    if (!guild?.roles?.cache) return 'Ban quản trị';

    const configured = getGuildConfig(guild.id).ticketStaffRoleIds;
    if (Array.isArray(configured)) {
        const selected = [...new Set(configured)].slice(0, 3).map(id => guild.roles.cache.get(id))
            .filter(role => role && role.id !== guild.id && !role.managed && !role.tags?.botId);
        return selected.length ? selected.map(role => `<@&${role.id}>`).join(', ')
            : guild.ownerId ? `<@${guild.ownerId}>` : 'Ban quản trị';
    }
    
    const adminRoles = guild.roles.cache.filter(role => 
        role.id !== guild.id && !role.managed && !role.tags?.botId &&
        role.permissions.has(PermissionFlagsBits.ManageChannels)
    );
    
    if (adminRoles.size === 0) return guild.ownerId ? `<@${guild.ownerId}>` : 'Ban quản trị';

    const top3Roles = Array.from(adminRoles.values())
        .sort((a, b) => b.position - a.position)
        .slice(0, 3);

    return top3Roles.map(r => `<@&${r.id}>`).join(', ');
}

let communitySaveTimer = null;
function scheduleCommunitySave() {
    if (!communitySaveTimer) communitySaveTimer = setTimeout(() => {
        communitySaveTimer = null; saveConfig();
    }, 1000).unref();
}
const voiceXpTracker = new VoiceXpTracker({ getConfig: getGuildConfig, changed: scheduleCommunitySave });
const monthlyLevels = createMonthlyLevelService({ getConfig: getGuildConfig, save: saveConfig });
const inviteEvents = createInviteEventService({ getConfig: getGuildConfig, save: saveConfig });
const confessionService = createConfessionService({ getConfig: getGuildConfig, save: saveConfig, getBotId: () => client.user.id });
const inviteTracker = new InviteTracker({ getConfig: getGuildConfig, save: saveConfig,
    onJoin: (member, record, metadata) => inviteEvents.joined(member, record, metadata).catch(() =>
        console.warn(`[InviteEvent] Chưa ghi được event ở server ${member.guild.id}.`)), fetchSnapshot: async guild => {
    const invites = await guild.invites.fetch();
    const vanity = guild.vanityURLCode ? await guild.fetchVanityData() : null;
    return inviteSnapshot(invites, vanity);
} });

async function announceVoiceLevel(guild, awards) {
    const system = getGuildConfig(guild.id).levelSystem;
    const channel = guild.channels.cache.get(system?.voiceNotifyChannelId);
    if (!channel) return;
    for (const award of awards.filter(Boolean)) {
        const before = getLevelFromExp(award.before); const after = getLevelFromExp(award.after);
        if (after <= before) continue;
        await channel.send({ embeds: [new EmbedBuilder().setColor(0x8B5CF6).setTitle('🔊 Lên cấp Voice!')
            .setDescription(`<@${award.userId}> đạt **Cấp Voice ${after}** tại máy chủ.\nLevel Voice được tính riêng với Chat.`)],
            allowedMentions: { parse: [], users: [award.userId] } }).catch(() => null);
    }
}

const BOOST_MESSAGE_TYPES = new Set([MessageType.GuildBoost, MessageType.GuildBoostTier1, MessageType.GuildBoostTier2, MessageType.GuildBoostTier3]);
const boostNoticesInFlight = new Set();
async function sendBoostThanks(member, eventId) {
    if (!member || member.user.bot) return;
    const settings = getGuildConfig(member.guild.id).boostThanks;
    if (!settings?.enabled || settings.recentEvents?.includes(eventId) || boostNoticesInFlight.has(eventId)) return;
    const channel = member.guild.channels.cache.get(settings.channelId);
    if (!channel) return;
    boostNoticesInFlight.add(eventId);
    try {
        await channel.send(buildMemberNotice('boost', member, settings));
        settings.recentEvents = [...(settings.recentEvents || []), eventId].slice(-100);
        saveConfig();
    } catch { console.warn(`[Community] Không gửi được cảm ơn Boost ở server ${member.guild.id}; kiểm tra quyền/kênh đã chọn.`); }
    finally { boostNoticesInFlight.delete(eventId); }
}

client.on('messageCreate', async message => {
    if (isTrapMessage(message, config.guilds?.[message.guild?.id])) return;
    if (!message.guild || !BOOST_MESSAGE_TYPES.has(message.type)) return;
    const member = message.member || await message.guild.members.fetch(message.author.id).catch(() => null);
    await sendBoostThanks(member, `message:${message.id}`);
});
client.on('guildMemberUpdate', async (oldMember, newMember) => {
    if (!isNewBoost(oldMember, newMember)) return;
    const guild = newMember.guild;
    const systemChannel = guild.systemChannel;
    // With visible system messages, each boost (including repeat boosts) is
    // handled by messageCreate. Use member transition only when those are absent.
    if (systemChannel && !guild.systemChannelFlags.has('SuppressPremiumSubscriptions') &&
        systemChannel.permissionsFor(guild.members.me)?.has(PermissionFlagsBits.ViewChannel)) return;
    await sendBoostThanks(newMember, `member:${guild.id}:${newMember.id}:${newMember.premiumSinceTimestamp}`);
});
client.on('guildMemberAdd', member => { inviteTracker.join(member).catch(() => null); });
client.on('guildMemberRemove', async member => {
    inviteTracker.leave(member);
    const state = { guild: member.guild, id: member.id, member, channelId: null };
    const award = voiceXpTracker.update(state, state);
    if (award) await announceVoiceLevel(member.guild, [award]);
    const settings = getGuildConfig(member.guild.id).goodbye;
    const channel = member.guild.channels.cache.get(settings?.channelId);
    if (!member.user.bot && settings?.enabled && channel) {
        await channel.send(buildMemberNotice('goodbye', member, settings)).catch(() =>
            console.warn(`[Community] Không gửi được tạm biệt ở server ${member.guild.id}; kiểm tra quyền/kênh đã chọn.`));
    }
});
client.on('inviteCreate', invite => inviteTracker.created(invite));
client.on('guildCreate', guild => { inviteTracker.seed(guild).catch(() => null); voiceXpTracker.resetGuild(guild); });
client.on('guildDelete', guild => {
    inviteTracker.forgetGuild(guild.id); voiceXpTracker.forgetGuild(guild.id);
    forgetDepartedGuild({ guildId: guild.id, client, config, save: saveConfig });
});
const handleTrapMessage = createTrapHandler({ getConfig: id => config.guilds?.[id] });
client.on('messageCreate', message => { handleTrapMessage(message).catch(() => console.warn('[Trap] Không xử lý được tin nhắn trong kênh bẫy.')); });
client.on('shardDisconnect', (_event, shardId) => {
    for (const guild of client.guilds.cache.values()) if (guild.shardId === shardId) {
        voiceXpTracker.suspendGuild(guild.id); inviteTracker.forgetGuild(guild.id);
    }
});
for (const event of ['shardReady', 'shardResume']) client.on(event, shardId => {
    for (const guild of client.guilds.cache.values()) if (guild.shardId === shardId) {
        voiceXpTracker.resetGuild(guild); inviteTracker.seed(guild).catch(() => null);
    }
});
client.on('voiceStateUpdate', async (oldState, newState) => {
    const award = voiceXpTracker.update(oldState, newState);
    if (award) await announceVoiceLevel(newState.guild, [award]);
});
let communityStarted = false;
client.on('clientReady', () => {
    if (communityStarted) return;
    communityStarted = true;
    for (const guild of client.guilds.cache.values()) {
        voiceXpTracker.resetGuild(guild); inviteTracker.seed(guild).catch(() => null);
        monthlyLevels.reconcile(guild).catch(() => null);
    }
    setInterval(() => {
        for (const guild of client.guilds.cache.values()) {
            if (!guild.available) { voiceXpTracker.forgetGuild(guild.id); continue; }
            announceVoiceLevel(guild, voiceXpTracker.tick(guild)).catch(() => null);
            monthlyLevels.reconcile(guild).catch(() => null);
        }
    }, 30_000).unref();
});
process.on('exit', () => { if (communitySaveTimer) saveConfig(); });
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    for (const guild of client.guilds.cache.values()) if (guild.available) voiceXpTracker.tick(guild);
    saveConfig(); process.exit(0);
});

// -----------------------------------------------------------------
// ☕ EMBED THÔNG TIN DONATE (gửi vào kênh donate tự động tạo bởi /setup)
// -----------------------------------------------------------------
function buildDonateEmbed() {
    const bankBin = '970436';      // Mã BIN VietQR của Vietcombank
    const accountNo = '9369144188';
    const accountName = 'DAO NGOC QUANG';

    const qrParams = new URLSearchParams();
    qrParams.set('addInfo', 'Ung ho MIMI BOT');
    qrParams.set('accountName', accountName);
    const qrUrl = `https://img.vietqr.io/image/${bankBin}-${accountNo}-compact2.png?${qrParams.toString()}`;

    const embed = new EmbedBuilder()
        .setColor(colors.THEME)
        .setTitle('💖 THÔNG TIN ỦNG HỘ (DONATE)')
        .setDescription(
            `> Mọi sự đóng góp của bạn đều giúp dự án duy trì máy chủ 24/7 tại MIMI BOT!\n\n` +
            `- **Ngân hàng:** Vietcombank (VCB)\n` +
            `- **Số tài khoản:** \`${accountNo}\`\n` +
            `- **Chủ tài khoản:** \`${accountName}\`\n` +
            `- **Nội dung chuyển khoản:** \`Ung ho MIMI BOT\`\n\n` +
            `Quét mã QR dưới đây bằng ứng dụng ngân hàng bất kỳ để chuyển khoản nhanh.`
        )
        .setImage(qrUrl)
        .setFooter({ text: 'Mọi khoản ủng hộ đều được dùng để duy trì máy chủ & phát triển bot' })
        .setTimestamp();

    const button = new ButtonBuilder()
        .setLabel('🔗 Tải mã QR gốc')
        .setStyle(ButtonStyle.Link)
        .setURL(qrUrl);

    const row = new ActionRowBuilder().addComponents(button);

    return { embed, components: [row] };
}

// Tạo (nếu chưa có) hoặc dùng lại kênh ☕-donate, rồi làm mới nội dung donate + mã QR.
// Dùng chung cho lệnh /setupdonate. TÁCH BIỆT hoàn toàn với /setup.
// Trả về kênh donate, hoặc null nếu không tạo được.
async function ensureDonateChannel(guild, gConfig) {
    let donateChan = guild.channels.cache.get(gConfig.donateChannelId)
        || guild.channels.cache.find(ch => ch.type === ChannelType.GuildText && ch.name.includes('donate'));

    if (!donateChan) {
        donateChan = await guild.channels.create({
            name: '☕-donate', type: ChannelType.GuildText,
            permissionOverwrites: [{ id: guild.id, allow: [PermissionFlagsBits.ViewChannel], deny: [PermissionFlagsBits.SendMessages] }]
        }).catch(() => null);
        if (!donateChan) return null;
    }

    gConfig.donateChannelId = donateChan.id;
    saveConfig();

    await clearBotMessages(donateChan);
    const donateData = buildDonateEmbed();
    await donateChan.send(embedToV2Payload(donateData.embed, { components: donateData.components })).catch(() => null);

    return donateChan;
}

function removeAccentsAndSpaces(str) {
    if (!str) return 'ticket';
    const result = str
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd').replace(/Đ/g, 'd')
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, '')
        .trim()
        .replace(/\s+/g, '-');
    return result || 'ho-tro';
}

// -----------------------------------------------------------------
// 🎭 HỆ THỐNG THÊM VAI TRÒ BẰNG REACTION EMOJI (TÁCH BIỆT VỚI /setup)
// -----------------------------------------------------------------
// Chuẩn hóa input emoji của admin thành "key" duy nhất để lưu vào config:
// - Emoji Unicode (😀): dùng chính ký tự đó làm key
// - Emoji tùy chỉnh server (<:name:id> hoặc <a:name:id>): dùng ID làm key
// Key này khớp với cách discord.js định danh reaction.emoji.id || reaction.emoji.name
function resolveEmojiKey(input) {
    if (!input || typeof input !== 'string') return { key: input, display: input, isCustom: false };
    const customMatch = input.match(/^<a?:(\w+):(\d+)>$/);
    if (customMatch) {
        return { key: customMatch[2], display: input, isCustom: true };
    }
    return { key: input, display: input, isCustom: false };
}

// Hàm phân giải Emoji toàn diện trong Server (hỗ trợ <:name:id>, <a:name:id>, ID, :name:, name hoặc Unicode)
async function resolveServerEmoji(guild, input) {
    if (!input || typeof input !== 'string') return null;
    const str = input.trim();

    // Đảm bảo cache emoji của server được fetch đầy đủ
    if (guild && guild.emojis && guild.emojis.cache.size === 0) {
        await guild.emojis.fetch().catch(() => null);
    }

    // 1. Dạng custom emoji chuẩn Discord: <:name:id> hoặc <a:name:id>
    const fullMatch = str.match(/^<(a?):(\w+):(\d+)>$/);
    if (fullMatch) {
        const isAnimated = fullMatch[1] === 'a';
        const name = fullMatch[2];
        const id = fullMatch[3];
        const emojiObj = (guild && guild.emojis.cache.get(id)) || guild.client.emojis.cache.get(id) || null;
        return {
            key: id,
            id: id,
            name: name,
            display: str,
            reactTarget: emojiObj || id,
            isCustom: true,
            emojiObj: emojiObj
        };
    }

    // 2. Dạng ID thuần số: 123456789012345678
    if (/^\d{17,20}$/.test(str)) {
        let emojiObj = (guild && guild.emojis.cache.get(str)) || guild.client.emojis.cache.get(str);
        if (!emojiObj && guild) {
            emojiObj = await guild.emojis.fetch(str).catch(() => null);
        }
        if (emojiObj) {
            return {
                key: emojiObj.id,
                id: emojiObj.id,
                name: emojiObj.name,
                display: `<${emojiObj.animated ? 'a' : ''}:${emojiObj.name}:${emojiObj.id}>`,
                reactTarget: emojiObj,
                isCustom: true,
                emojiObj: emojiObj
            };
        }
    }

    // 3. Dạng tên emoji: :tên_emoji: hoặc tên_emoji (không phân biệt hoa thường)
    const cleanName = str.replace(/^:/, '').replace(/:$/, '').trim().toLowerCase();
    if (cleanName && guild && guild.emojis) {
        let found = guild.emojis.cache.find(e => e.name.toLowerCase() === cleanName);
        if (!found) {
            found = guild.client.emojis.cache.find(e => e.name.toLowerCase() === cleanName);
        }
        if (found) {
            return {
                key: found.id,
                id: found.id,
                name: found.name,
                display: `<${found.animated ? 'a' : ''}:${found.name}:${found.id}>`,
                reactTarget: found,
                isCustom: true,
                emojiObj: found
            };
        }
    }

    // 4. Dạng Unicode Emoji thông thường (😀, 🎮, ⭐, v.v.)
    return {
        key: str,
        id: null,
        name: str,
        display: str,
        reactTarget: str,
        isCustom: false,
        emojiObj: null
    };
}


// Vẽ lại embed của bảng Reaction Role dựa trên danh sách emoji -> vai trò hiện tại
async function updateReactionRoleEmbed(message, panelData) {
    if (panelData.mode === 'select') return message.edit(buildPresetPanel(panelData));
    const lines = Object.values(panelData.roles || {}).map(r => 
        `${r.display} ➜ <@&${r.roleId}>${r.description ? ` — *${r.description}*` : ''}`
    );

    const previous = readMessageEmbed(message);
    const baseEmbed = previous ? EmbedBuilder.from(previous) : new EmbedBuilder().setColor('#5865F2');
    const headDesc = panelData.baseDescription || '';
    const listText = lines.length > 0 ? lines.join('\n') : '*(Chưa có vai trò nào được gắn)*';

    baseEmbed.setDescription(`${headDesc}${headDesc ? '\n\n' : ''}${listText}`);
    await message.edit({ embeds: [baseEmbed] }).catch(() => null);
}

// -----------------------------------------------------------------
// 📋 HÀM XÂY DỰNG TRANG LỊCH SỬ KỶ LUẬT (PHÂN TRANG /KYLUAT)
// -----------------------------------------------------------------
function buildDisciplinePage(targetUser, gConfig, page = 1, commandAuthorId, filterType = 'all') {
    const record = gConfig.modHistory?.[targetUser.id] || { warnCount: 0, muteCount: 0, kickCount: 0, banCount: 0, historyLog: [] };
    const historyLog = record.historyLog || [];

    const filteredLog = filterType === 'all'
        ? historyLog
        : historyLog.filter(item => item.type === filterType);

    // Sắp xếp vi phạm mới nhất lên đầu
    const sortedLog = [...filteredLog].sort((a, b) => b.timestamp - a.timestamp);

    const itemsPerPage = 5;
    const totalPages = Math.max(1, Math.ceil(sortedLog.length / itemsPerPage));
    const currentPage = Math.max(1, Math.min(page, totalPages));

    const startIndex = (currentPage - 1) * itemsPerPage;
    const pageItems = sortedLog.slice(startIndex, startIndex + itemsPerPage);

    const typeLabelMap = {
        'warn': '⚠️ Cảnh cáo',
        'mute': '🔇 Mute',
        'kick': '👢 Kick',
        'ban': '🔨 Ban',
        'admin_edit': '⚙️ Điều chỉnh'
    };

    let detailText = '';
    if (pageItems.length === 0) {
        detailText = '*(Không tìm thấy lịch sử vi phạm phù hợp)*';
    } else {
        detailText = pageItems.map((item, idx) => {
            const dateStr = formatTimeVN(item.timestamp);
            const typeStr = typeLabelMap[item.type] || item.type.toUpperCase();
            // Cắt bớt lý do để tổng description luôn nằm dưới giới hạn 4096 ký tự của embed
            const reasonStr = String(item.reason ?? 'Không có lý do').slice(0, 300);
            return `### ${startIndex + idx + 1}. [${dateStr}] ${typeStr}\n> **Lý do:** ${reasonStr}\n> **Bởi:** ${item.moderator}`;
        }).join('\n\n');
    }

    const embed = new EmbedBuilder()
        .setColor(colors.THEME)
        .setTitle(`📋 LỊCH SỬ KỶ LUẬT — ${targetUser.username.toUpperCase()}`)
        .setThumbnail(targetUser.displayAvatarURL({ dynamic: true }))
        .setDescription(
            `## 📜 Lịch sử vi phạm của ${targetUser}\n` +
            `> Tổng số cảnh cáo: **${record.warnCount || 0}**\n\n` +
            `**Tóm tắt số lần vi phạm:**\n` +
            `- ⚠️ Cảnh cáo: \`${record.warnCount || 0}\`\n` +
            `- 🔇 Mute: \`${record.muteCount || 0}\`\n` +
            `- 👢 Kick: \`${record.kickCount || 0}\`\n` +
            `- 🔨 Ban: \`${record.banCount || 0}\`\n\n` +
            `**Chi tiết lịch sử (Trang ${currentPage}/${totalPages}):**\n\n${detailText}`
        )
        .setTimestamp();

    const components = [];

    // Bộ lọc Select Menu
    const filterSelect = new StringSelectMenuBuilder()
        .setCustomId(`kyluat_filter_${targetUser.id}_${currentPage}_${commandAuthorId}`)
        .setPlaceholder('🔍 Chọn loại vi phạm để lọc...')
        .addOptions(
            new StringSelectMenuOptionBuilder().setLabel('📋 Xem tất cả').setValue('all').setDefault(filterType === 'all'),
            new StringSelectMenuOptionBuilder().setLabel('⚠️ Cảnh cáo').setValue('warn').setDefault(filterType === 'warn'),
            new StringSelectMenuOptionBuilder().setLabel('🔇 Tạm tắt tiếng').setValue('mute').setDefault(filterType === 'mute'),
            new StringSelectMenuOptionBuilder().setLabel('👢 Đưa khỏi máy chủ').setValue('kick').setDefault(filterType === 'kick'),
            new StringSelectMenuOptionBuilder().setLabel('🚫 Cấm vào máy chủ').setValue('ban').setDefault(filterType === 'ban'),
            new StringSelectMenuOptionBuilder().setLabel('⚙️ Điều chỉnh quản trị').setValue('admin_edit').setDefault(filterType === 'admin_edit')
        );

    components.push(new ActionRowBuilder().addComponents(filterSelect));

    // Nút chuyển trang
    const prevButton = new ButtonBuilder()
        .setCustomId(`kyluat_prev_${targetUser.id}_${currentPage}_${commandAuthorId}_${filterType}`)
        .setLabel('◀️ Trước')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(currentPage === 1);

    const nextButton = new ButtonBuilder()
        .setCustomId(`kyluat_next_${targetUser.id}_${currentPage}_${commandAuthorId}_${filterType}`)
        .setLabel('Sau ▶️')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(currentPage === totalPages);

    components.push(new ActionRowBuilder().addComponents(prevButton, nextButton));

    return { embeds: [embed], components };
}

// -----------------------------------------------------------------
// 🎰 HỆ THỐNG LƯU TRỮ GIẢI TRÍ TOÀN CẦU (ĐỒNG BỘ HÓA LIÊN SERVER)
// -----------------------------------------------------------------
const economyPath = path.join(__dirname, 'economy.json');
let economyData = {};

if (fs.existsSync(economyPath)) {
    try {
        economyData = JSON.parse(fs.readFileSync(economyPath, 'utf-8'));
        if (!economyData || typeof economyData !== 'object' || Array.isArray(economyData)) throw new Error('Kho kinh tế phải là object.');
    } catch (e) {
        console.error('❌ Không đọc được economy.json. Dừng bot để giữ nguyên dữ liệu; hãy khôi phục bản sao lưu.');
        process.exit(1);
    }
}

async function sendEconomyOwnerAlert(userId, guildId, totalEarned, threshold, currentBalance, sources) {
    try {
        const targetGuild = guildId ? client.guilds.cache.get(guildId) : null;
        const targetUser = await client.users.fetch(userId).catch(() => null);
        const dateStr = nowVN().toISOString().slice(0, 10).replace(/-/g, '');
        const alertId = `MIMI-ECO-${dateStr}-${userId.slice(-4)}`;

        const sourceSummary = Object.entries(sources || {})
            .map(([src, amt]) => `• ${src}: **${amt.toLocaleString()} xu**`)
            .join('\n');

        const alertEmbed = new EmbedBuilder()
            .setColor('#E74C3C')
            .setTitle('🚨 CẢNH BÁO KINH TẾ MIMI (VƯỢT NGƯỠNG THU NHẬP)')
            .setDescription(
                `👤 **Người dùng:** ${targetUser ? targetUser.tag : userId}\n` +
                `🆔 **User ID:** \`${userId}\`\n` +
                `🏰 **Server:** ${targetGuild ? targetGuild.name : (guildId || 'N/A')} (\`${guildId || 'N/A'}\`)\n\n` +
                `📈 **Tổng thu nhập hôm nay:** **${totalEarned.toLocaleString()} xu**\n` +
                `🎯 **Ngưỡng cảnh báo:** **${threshold.toLocaleString()} xu**\n` +
                `💰 **Số dư hiện tại:** **${currentBalance.toLocaleString()} xu**\n\n` +
                `📊 **Chi tiết nguồn thu nhập:**\n${sourceSummary || 'N/A'}\n\n` +
                `🕒 **Thời gian:** ${formatTimeVN(Date.now())} (Asia/Ho_Chi_Minh)\n` +
                `🏷️ **Alert ID:** \`${alertId}\``
            )
            .setFooter({ text: 'Mimi Economy Security Guard' });
        const alertPayload = embedToV2Payload(alertEmbed);

        const alertChannel = await ensureGuildAlertChannel(targetGuild);
        if (alertChannel) {
            await alertChannel.send({ ...alertPayload, allowedMentions: { parse: [] } }).catch(err => {
                console.warn(`⚠️ [Economy Alert] Không thể gửi cảnh báo vào kênh server ${guildId}: ${err.message}`);
            });
        } else {
            console.warn(`⚠️ [Economy Alert] Không có kênh cảnh báo khả dụng ở server ${guildId || 'N/A'}.`);
        }

        // Gửi DM cảnh báo trực tiếp cho người chơi
        if (targetUser && targetUser.id !== OWNER_ID) {
            const userWarningEmbed = new EmbedBuilder()
                .setColor('#F1C40F')
                .setTitle('⚠️ CẢNH BÁO TỪ HỆ THỐNG MIMI BOT')
                .setDescription(
                    `Chào bạn,\n\nHệ thống ghi nhận hôm nay bạn đã kiếm được hơn **${threshold.toLocaleString()} xu** (Tổng: **${totalEarned.toLocaleString()} xu**).\n\n` +
                    `Hãy chú ý giữ gìn sức khỏe, tránh lạm dụng và cày cuốc quá sức nhé! Việc sử dụng tool auto có thể dẫn đến việc bị khóa tài khoản vĩnh viễn.\n\n` +
                    `Chúc bạn chơi game vui vẻ!`
                )
                .setFooter({ text: 'Mimi Economy Security' });
            
            await targetUser.send(embedToV2Payload(userWarningEmbed)).catch(() => {
                console.warn(`⚠️ Không thể gửi DM cảnh báo cho User (${userId})`);
            });
        }
    } catch (err) {
        console.error('❌ Lỗi khi gửi cảnh báo economy:', err);
    }
}

function addTransaction(userId, type, amount, desc) {
    if (!economyData[userId]) return;
    const user = economyData[userId];
    if (!user.transactions) user.transactions = [];
    user.transactions.unshift({
        time: Date.now(),
        type: type,
        amount: Number(amount) || 0,
        desc: desc
    });
    if (user.transactions.length > 20) {
        user.transactions.pop();
    }
}

function recordEconomyIncome(userId, guildId, amount, source) {
    if (!economyData[userId]) {
        economyData[userId] = { balance: 100, lastDaily: "" };
    }
    const user = economyData[userId];

    const todayKey = nowVN().toISOString().slice(0, 10);
    if (!user.dailyEarnings || user.dailyEarnings.dateKey !== todayKey) {
        user.dailyEarnings = { dateKey: todayKey, totalEarned: 0, alertSent: false, sources: {}, autoBanned: false };
    }

    const numAmount = Number(amount) || 0;
    user.dailyEarnings.totalEarned += numAmount;
    if (!user.dailyEarnings.sources) user.dailyEarnings.sources = {};
    user.dailyEarnings.sources[source] = (user.dailyEarnings.sources[source] || 0) + numAmount;

    const THRESHOLD = Number(process.env.ECONOMY_DAILY_ALERT_THRESHOLD) || 5_000_000;
    if (user.dailyEarnings.totalEarned >= THRESHOLD && !user.dailyEarnings.alertSent) {
        user.dailyEarnings.alertSent = true;
        sendEconomyOwnerAlert(userId, guildId, user.dailyEarnings.totalEarned, THRESHOLD, user.balance, user.dailyEarnings.sources);
    }

    // 🚨 Tự động ban khi thu nhập trong ngày vượt 25.000.000 xu (Chống lạm phát & cày clone/tool)
    const AUTO_BAN_THRESHOLD = 25_000_000;
    if (user.dailyEarnings.totalEarned > AUTO_BAN_THRESHOLD && !user.dailyEarnings.autoBanned && !isMinigameBanned(userId)) {
        user.dailyEarnings.autoBanned = true;
        const guildName = guildId ? (client.guilds.cache.get(guildId)?.name || 'Hệ thống Mimi') : 'Hệ thống Mimi';
        applyMinigameBan(
            userId,
            `Kiếm quá 25,000,000 xu trong 1 ngày (Tổng thu nhập: ${user.dailyEarnings.totalEarned.toLocaleString()} xu)`,
            null, // Cấp bậc tự động: lần 1 = 1 ngày, lần 2 = 2 ngày, ..., lần 10 = vĩnh viễn
            client.user,
            guildName,
            guildId
        );
        sendEconomyOwnerAlert(userId, guildId, user.dailyEarnings.totalEarned, AUTO_BAN_THRESHOLD, user.balance, user.dailyEarnings.sources);
    }

    saveEconomy();
}

// Ghi economy.json theo lô: mỗi tin nhắn chat đều chạm vào economy (cày XP) nên
// ghi đồng bộ ngay lập tức sẽ chặn event loop. saveEconomy() chỉ đánh dấu "bẩn",
// dữ liệu được ghi xuống đĩa tối đa 1 lần mỗi ECONOMY_FLUSH_MS.
const ECONOMY_FLUSH_MS = 5000;
let economyDirty = false;
let economyFlushTimer = null;

function flushEconomy() {
    if (!economyDirty) return;
    const tempPath = economyPath + '.tmp';
    try {
        fs.writeFileSync(tempPath, JSON.stringify(economyData, null, 2));
        fs.renameSync(tempPath, economyPath);
        economyDirty = false;
    } catch (e) {
        console.error("❌ Không thể lưu file economy.json an toàn:", e);
    }
}

function saveEconomy() {
    economyDirty = true;
    if (economyFlushTimer) return;
    economyFlushTimer = setTimeout(() => {
        economyFlushTimer = null;
        flushEconomy();
    }, ECONOMY_FLUSH_MS);
    if (typeof economyFlushTimer.unref === 'function') economyFlushTimer.unref();
}

// Không để mất dữ liệu khi PM2 restart/stop hoặc tiến trình thoát bình thường
process.on('exit', () => flushEconomy());
for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
        flushEconomy();
        process.exit(0);
    });
}

// -----------------------------------------------------------------
// 📈 SERVICE TÍNH TOÁN VÀ THĂNG CẤP XP
// -----------------------------------------------------------------
const MAX_LEVEL = 9999;
const XP_PER_LEVEL = 5000; // Đơn vị XP mỗi bậc: cấp bắt đầu từ 0

// XP cần để vượt qua cấp hiện tại: 5.000 × (cấp + 1)
// -> cấp 0 cần 5.000 (đạt cấp 1), cấp 1 cần 10.000 (đạt cấp 2), ...
function xpNeededForLevel(level) {
    return XP_PER_LEVEL * (level + 1);
}

function checkLevelUp(currentXp, currentLevel) {
    let xp = currentXp;
    let level = currentLevel;
    let leveledUp = false;
    let bonusEarned = 0;

    while (level < MAX_LEVEL) {
        const xpNeeded = xpNeededForLevel(level);
        if (xp >= xpNeeded) {
            xp -= xpNeeded;
            level++;
            leveledUp = true;
            bonusEarned += XP_PER_LEVEL * level; // Xu thưởng = 5.000 × cấp vừa đạt
        } else {
            break;
        }
    }
    return { leveledUp, level, remainingXp: xp, bonusEarned };
}

function addXp(userId, amount) {
    const user = getUserData(userId);
    if (user.level >= MAX_LEVEL) {
        user.xp = 0;
        saveEconomy();
        return { leveledUp: false, oldLevel: user.level, newLevel: user.level };
    }

    user.xp += amount;
    const oldLevel = user.level;
    const check = checkLevelUp(user.xp, user.level);

    if (check.leveledUp) {
        const levelsGained = check.level - oldLevel;
        user.level = check.level;
        user.xp = check.remainingXp;

        const levelBonus = check.bonusEarned; // Tổng xu thưởng = Σ (5.000 × mỗi cấp đạt được)
        user.balance += levelBonus;
        saveEconomy();
        return { leveledUp: true, oldLevel, newLevel: user.level, levelsGained, levelBonus };
    }

    saveEconomy();
    return { leveledUp: false, oldLevel, newLevel: user.level };
}

// -----------------------------------------------------------------
// 🔑 HỆ THỐNG GHI NHỚ KÊNH ĐÃ TẠO (PERSISTENCE)
// -----------------------------------------------------------------
const channelsPath = path.join(__dirname, 'created_channels.json');
let createdChannels = [];

if (fs.existsSync(channelsPath)) {
    try {
        createdChannels = JSON.parse(fs.readFileSync(channelsPath, 'utf-8'));
        if (!Array.isArray(createdChannels)) throw new Error('Kho kênh phải là danh sách.');
    } catch (e) {
        console.error('❌ Không đọc được created_channels.json. Dừng bot để giữ nguyên dữ liệu; hãy khôi phục bản sao lưu.');
        process.exit(1);
    }
}

function saveCreatedChannels() {
    const tempPath = channelsPath + '.tmp';
    try {
        fs.writeFileSync(tempPath, JSON.stringify(createdChannels, null, 2));
        fs.renameSync(tempPath, channelsPath);
        return true;
    } catch (e) {
        console.error("❌ Không thể lưu file created_channels.json an toàn:", e);
        return false;
    }
}

function registerCreatedChannel(channelId, guildId, ticketState) {
    if (!createdChannels.some(c => c.channelId === channelId)) {
        createdChannels.push({ channelId, guildId, ...(ticketState ? { ticket: ticketState } : {}) });
        saveCreatedChannels();
    }
}

function getTicketState(channelId) {
    return normalizeTicketState(createdChannels.find(entry => entry.channelId === channelId)?.ticket);
}

function saveTicketState(channelId, guildId, state) {
    const ticket = normalizeTicketState(state);
    if (!ticket) throw new Error('Trạng thái ticket không hợp lệ.');
    let entry = createdChannels.find(item => item.channelId === channelId && item.guildId === guildId);
    if (!entry) { entry = { channelId, guildId }; createdChannels.push(entry); }
    const previous = entry.ticket;
    entry.ticket = ticket;
    if (!saveCreatedChannels()) {
        entry.ticket = previous;
        throw new Error('Không thể lưu trạng thái ticket; đã giữ nguyên phòng.');
    }
    return ticket;
}

function unregisterCreatedChannel(channelId) {
    createdChannels = createdChannels.filter(c => c.channelId !== channelId);
    saveCreatedChannels();
}

async function syncChannels() {
    console.log("🔄 Bắt đầu đồng bộ hóa và kết nối lại các kênh đã tạo...");
    const activeList = [];

    for (const entry of createdChannels) {
        try {
            const channel = client.channels.cache.get(entry.channelId) || await client.channels.fetch(entry.channelId);
            if (channel) {
                activeList.push(entry);
            } else {
                activeList.push(entry); // Chưa có xác nhận UnknownChannel thì không xoá trạng thái ticket.
                console.warn(`[Ticket] Chưa kiểm chứng được kênh ${entry.channelId}; giữ bản ghi.`);
            }
        } catch (err) {
            if (err.code === 10003) console.log(`Đã xác nhận kênh ${entry.channelId} không còn tồn tại.`);
            else {
                activeList.push(entry);
                console.error(`Lỗi tạm khi đồng bộ kênh ${entry.channelId}; giữ bản ghi:`, err.message);
            }
        }
    }

    createdChannels = activeList;
    saveCreatedChannels();
    console.log("✅ Đồng bộ hóa kênh hoàn tất!");
}

// -----------------------------------------------------------------
// 🔤 STATE TRÒ CHƠI NỐI TỪ (LƯU TRONG BỘ NHỚ, TÁCH BIỆT MỖI KÊNH)
// Key: channelId → { active, lastWord, lastUserId, usedWords: Set }
// -----------------------------------------------------------------
// Map lưu setInterval ID của các giveaway đang chạy (messageId → intervalId)
const giveawayTimers = new Map();

// -----------------------------------------------------------------
// 🃏 STATE TRÒ CHƠI BLACKJACK (LƯU TRONG BỘ NHỚ, KEY = userId — mỗi người chỉ chơi 1 ván cùng lúc)
// -----------------------------------------------------------------
const blackjackGames = new Map();

function bjCreateDeck() {
    const suits = ['♠', '♥', '♦', '♣'];
    const ranks = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
    const deck = [];
    for (const s of suits) for (const r of ranks) deck.push({ r, s });
    // Xáo bài kiểu Fisher-Yates
    for (let i = deck.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    return deck;
}

function bjDraw(deck) {
    if (deck.length === 0) deck.push(...bjCreateDeck());
    return deck.pop();
}

function bjHandValue(hand) {
    let total = 0;
    let aces = 0;
    for (const c of hand) {
        if (c.r === 'A') { total += 11; aces++; }
        else if (c.r === 'J' || c.r === 'Q' || c.r === 'K') total += 10;
        else total += parseInt(c.r, 10);
    }
    while (total > 21 && aces > 0) { total -= 10; aces--; }
    return total;
}

function bjIsXiban(hand) {
    return hand.length === 2 && hand[0].r === 'A' && hand[1].r === 'A';
}

function bjIsXilat(hand) {
    return hand.length === 2 && bjHandValue(hand) === 21;
}

function bjBuildPayload(game, options = {}) {
    return buildBlackjackPayload(game, {
        playerValue: bjHandValue(game.playerHand), dealerValue: bjHandValue(game.dealerHand), ...options
    });
}

// Bot rút bài theo luật chuẩn: rút tới khi đạt tối thiểu 17 điểm, dừng ở mọi mức 17
function bjDealerPlay(game) {
    while (bjHandValue(game.dealerHand) < 17) {
        game.dealerHand.push(bjDraw(game.deck));
    }
}

// Kết thúc ván: tính toán kết quả, cộng/trừ xu, sửa tin nhắn, dọn state
async function bjEndGame(game, message, outcomeOverride = null) {
    if (blackjackGames.get(game.userId) !== game) return; // Ván đã kết thúc bởi luồng khác
    if (game.timeoutHandle) clearTimeout(game.timeoutHandle);
    blackjackGames.delete(game.userId);

    const userData = getUserData(game.userId);
    const playerVal = bjHandValue(game.playerHand);
    let outcome = outcomeOverride;

    if (!outcome) {
        bjDealerPlay(game);
        const dealerVal = bjHandValue(game.dealerHand);
        if (dealerVal > 21) outcome = 'win';
        else if (dealerVal > playerVal) outcome = 'lose';
        else if (dealerVal < playerVal) outcome = 'win';
        else outcome = 'push';
    }

    let resultText, resultColor, payout = 0;
    if (outcome === 'penalty') {
        payout = 0;
        const penaltyAmount = game.totalBet * 5;
        const actualPenalty = Math.min(userData.balance, penaltyAmount - game.totalBet);
        if (actualPenalty > 0) {
            userData.balance -= actualPenalty;
            saveEconomy();
        }
        resultText = `👿 **ĐỀN BÀI!** Bạn dừng khi dưới 15 điểm (Non). Bị phạt x5 cược: **-${penaltyAmount.toLocaleString()} xu**`;
        resultColor = '#800080';
    } else if (outcome === 'xiban') {
        payout = game.totalBet * 5;
        resultText = `🎉 **XÌ BÀN!** Bạn bốc được 2 lá Xì (Át) ngay từ đầu! +**${(payout - game.totalBet).toLocaleString()} xu** (x4 cược)`;
        resultColor = '#FFD700';
    } else if (outcome === 'xilat' || outcome === 'blackjack') {
        payout = game.totalBet * 6;
        resultText = `🎉 **XÌ LÁT!** Bạn có 21 điểm ngay từ đầu! +**${(payout - game.totalBet).toLocaleString()} xu** (x5 cược)`;
        resultColor = '#57F287';
    } else if (outcome === 'ngulinh') {
        payout = game.totalBet * 4;
        resultText = `🎉 **NGŨ LINH!** Bạn đã bốc 5 lá mà không quá 21 điểm! +**${(payout - game.totalBet).toLocaleString()} xu** (x3 cược)`;
        resultColor = '#FF8C00';
    } else if (outcome === 'push') {
        payout = game.totalBet;
        resultText = `🤝 **HÒA!** Hoàn lại tiền cược — không lời không lỗ.`;
        resultColor = '#FEE75C';
    } else if (outcome === 'win') {
        payout = game.totalBet * 2;
        resultText = playerVal > 21
            ? `🎉 **THẮNG!** +**${game.totalBet.toLocaleString()} xu**`
            : `🎉 **THẮNG!** Bot quắc/thấp điểm hơn. +**${game.totalBet.toLocaleString()} xu**`;
        resultColor = '#57F287';
    } else { // lose
        payout = 0;
        resultText = playerVal > 21
            ? `💸 **QUẮC (Bust)!** Bạn vượt quá 21 điểm — Mất **-${game.totalBet.toLocaleString()} xu**`
            : `💸 **THUA!** Mất **-${game.totalBet.toLocaleString()} xu**`;
        resultColor = '#ED4245';
    }

    if (payout > 0) {
        userData.balance += payout;
        const profit = payout - game.totalBet;
        if (profit > 0) {
            recordEconomyIncome(game.userId, game.guildId, profit, 'blackjack_win');
            addTransaction(game.userId, 'in', profit, 'Thắng xì dách (Blackjack)');
        }
    }
    saveEconomy();
    resultText += `\nSố dư: **${userData.balance.toLocaleString()} xu**`;

    return message.edit(bjBuildPayload(game, { reveal: true, resultText, resultColor })).catch(() => null);
}

// Hàm kiểm tra và phân giải số tiền cược hợp lệ (dùng chung toàn bot)
function parseBetGlobal(rawArg, balance) {
    const MAX_BET = 250_000;
    if (!rawArg) return { bet: 0, error: `❌ Thiếu số tiền cược!\nCược tối đa: **${MAX_BET.toLocaleString()} xu/lần** (Dùng \`all\` để cược tối đa)` };
    let str = String(rawArg).toLowerCase().trim().replace(/,/g, '');
    if (str === 'all') {
        const bet = Math.min(balance, MAX_BET);
        if (bet <= 0) return { bet: 0, error: '❌ Bạn không có xu để đặt cược!' };
        return { bet, error: null };
    }
    let multiplier = 1;
    if (str.endsWith('k')) {
        multiplier = 1000;
        str = str.slice(0, -1);
    } else if (str.endsWith('m')) {
        multiplier = 1000000;
        str = str.slice(0, -1);
    }
    if (!/^\d+(\.\d+)?$/.test(str)) return { bet: 0, error: '❌ Số tiền cược không hợp lệ! Nhập số (Ví dụ: `50000` hoặc `50k`) hoặc `all`.' };
    const bet = Math.floor(parseFloat(str) * multiplier);
    if (isNaN(bet) || bet <= 0) return { bet: 0, error: '❌ Số tiền cược không hợp lệ!' };
    if (bet > MAX_BET) return { bet: 0, error: `❌ Cược tối đa mỗi lần là **${MAX_BET.toLocaleString()} xu**! Dùng \`all\` để cược tối đa.` };
    if (bet > balance) return { bet: 0, error: `❌ Bạn không đủ xu! Số dư hiện có: **${balance.toLocaleString()} xu**.` };
    return { bet, error: null };
}

// ==========================================
// ⛏️ TRÒ CHƠI ĐÀO KIM CƯƠNG (MINES - CHUẨN OWO BOT)
// ==========================================
const diamondMineGames = new Map();

function calculateMinesMultiplier(k, M) {
    if (k <= 0) return 0;
    const D = 9 - M;
    if (k > D) return 0;
    let prob = 1.0;
    for (let i = 0; i < k; i++) {
        prob *= (D - i) / (9 - i);
    }
    return (1.0 / prob) * 0.94;
}

function createMineGame(userId, guildId, bet, minesCount = 1) {
    const clampedMines = Math.max(1, Math.min(8, minesCount));
    const diamondsTotal = 9 - clampedMines;
    const tiles = Array(diamondsTotal).fill('diamond').concat(Array(clampedMines).fill('bomb'));
    for (let i = tiles.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [tiles[i], tiles[j]] = [tiles[j], tiles[i]];
    }

    const nextMult = calculateMinesMultiplier(1, clampedMines);
    return {
        id: `${userId}_${Date.now()}`,
        userId,
        guildId,
        bet,
        minesCount: clampedMines,
        diamondsTotal,
        diamondsFound: 0,
        grid: tiles.map(type => ({ type, clicked: false })),
        currentMultiplier: 1.0,
        currentCashOut: 0,
        nextMultiplier: nextMult,
        nextCashOut: Math.round(bet * nextMult),
        isGameOver: false,
        touchedMineIdx: -1,
        startTime: Date.now(),
        message: null,
        timeoutHandle: null
    };
}

function buildMineEmbed(game, status = 'playing') {
    const states = {
        playing: ['⛏️ Chọn một ô để tìm kim cương', 0x2DD4BF],
        touched_mine: ['💥 Trúng mìn · Ván chơi kết thúc', 0xF87171],
        cashed_out: ['💰 Đã thu thưởng', 0x22C55E],
        cleared: ['🎉 Đã tìm hết kim cương', 0x22C55E]
    };
    const [headline, color] = states[status] || states.playing;
    const currentValue = game.diamondsFound > 0 ? game.currentCashOut.toLocaleString('vi-VN') : '0';
    const currentMultiplier = ((game.currentMultiplier || 1) + 1e-9).toFixed(2);
    const nextValue = game.nextCashOut > 0 ? game.nextCashOut.toLocaleString('vi-VN') : '—';
    const nextMultiplier = game.nextMultiplier > 0 ? ` · x${((game.nextMultiplier || 1) + 1e-9).toFixed(2)}` : '';
    const embed = new EmbedBuilder()
        .setColor(color)
        .setTitle('⛏️ Mines · Hầm mỏ kim cương')
        .setDescription(`**${headline}**\nNgười chơi · <@${game.userId}>`)
        .addFields(
            { name: '💰 Tiền cược', value: `**${game.bet.toLocaleString('vi-VN')} xu**`, inline: true },
            { name: '💣 Mìn trong bàn', value: `**${game.minesCount}** ô`, inline: true },
            { name: '💎 Kim cương đã tìm', value: `**${game.diamondsFound}/${game.diamondsTotal}**`, inline: true },
            { name: status === 'touched_mine' ? '💸 Phần thưởng đã mất' : '💵 Có thể thu thưởng', value: `${status === 'touched_mine' ? '~~' : '**'}${currentValue} xu · x${currentMultiplier}${status === 'touched_mine' ? '~~' : '**'}`, inline: false }
        );
    if (status === 'playing') embed.addFields({ name: '📈 Nếu mở thêm một ô an toàn', value: `**${nextValue} xu${nextMultiplier}**`, inline: false });
    return embed.setFooter({ text: status === 'playing'
        ? 'Chọn ô theo số bên dưới · Thu thưởng sau khi tìm được kim cương'
        : 'Dùng mimines hoặc /mines để bắt đầu một ván mới' });
}

function buildMineGridRows(game) {
    const rows = [];
    const isGameOver = game.isGameOver;

    for (let r = 0; r < 3; r++) {
        const row = new ActionRowBuilder();
        for (let c = 0; c < 3; c++) {
            const idx = r * 3 + c;
            const tile = game.grid[idx];
            const btn = new ButtonBuilder().setCustomId(`mine_tile_${game.id}_${idx}`).setLabel(String(idx + 1));

            if (!isGameOver) {
                if (tile.clicked) {
                    btn.setEmoji('💎')
                        .setStyle(ButtonStyle.Success)
                        .setDisabled(true);
                } else {
                    btn.setEmoji('🪨')
                        .setStyle(ButtonStyle.Secondary)
                        .setDisabled(false);
                }
            } else {
                btn.setDisabled(true);
                if (tile.clicked) {
                    if (tile.type === 'bomb') {
                        btn.setEmoji('💥')
                            .setStyle(ButtonStyle.Danger);
                    } else {
                        btn.setEmoji('💎')
                            .setStyle(ButtonStyle.Success);
                    }
                } else {
                    if (tile.type === 'bomb') {
                        btn.setEmoji('💣')
                            .setStyle(ButtonStyle.Secondary);
                    } else {
                        btn.setEmoji('💎')
                            .setStyle(ButtonStyle.Secondary);
                    }
                }
            }
            row.addComponents(btn);
        }
        rows.push(row);
    }

    // Giữ custom ID và điều kiện thu thưởng; đổi nhãn theo giao diện Mimi.
    const cashOutBtn = new ButtonBuilder()
        .setCustomId(`mine_cashout_${game.id}`)
        .setLabel('Thu thưởng')
        .setEmoji('💵')
        .setStyle(ButtonStyle.Success)
        .setDisabled(isGameOver || game.diamondsFound === 0);

    rows.push(new ActionRowBuilder().addComponents(cashOutBtn));
    return rows;
}

// ==========================================
// 🎴 TRÒ CHƠI CAO THẤP (HIGH-LOW / HI-LO)
// ==========================================
const highLowGames = new Map();
const HILO_MULTIPLIERS = [1.0, 1.4, 2.1, 3.2, 5.0, 8.0, 14.0, 25.0, 50.0];

function hiloCreateDeck() {
    const suits = ['♠', '♥', '♦', '♣'];
    const ranks = [
        { r: '2', v: 2 }, { r: '3', v: 3 }, { r: '4', v: 4 }, { r: '5', v: 5 },
        { r: '6', v: 6 }, { r: '7', v: 7 }, { r: '8', v: 8 }, { r: '9', v: 9 },
        { r: '10', v: 10 }, { r: 'J', v: 11 }, { r: 'Q', v: 12 }, { r: 'K', v: 13 },
        { r: 'A', v: 14 }
    ];
    const deck = [];
    for (const s of suits) {
        for (const rk of ranks) {
            deck.push({ r: rk.r, s, v: rk.v, label: `${rk.r} ${s}` });
        }
    }
    for (let i = deck.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    return deck;
}

function hiloDraw(deck) {
    if (deck.length === 0) deck.push(...hiloCreateDeck());
    return deck.pop();
}

function buildHiLoControls(game, isGameOver = false) {
    if (isGameOver) return [];
    const currentWin = Math.floor(game.bet * game.currentMultiplier);
    if (game.maxReached) {
        return [new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('hilo_cashout')
                .setLabel(`💰 Thu thưởng tối đa (${currentWin.toLocaleString('vi-VN')} xu)`)
                .setStyle(ButtonStyle.Success)
        )];
    }
    return [
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('hilo_higher')
                .setLabel('🔺 Cao Hơn')
                .setStyle(ButtonStyle.Primary),
            new ButtonBuilder()
                .setCustomId('hilo_lower')
                .setLabel('🔻 Thấp Hơn')
                .setStyle(ButtonStyle.Danger),
            new ButtonBuilder()
                .setCustomId('hilo_cashout')
                .setLabel(`💰 Thu thưởng (${currentWin.toLocaleString('vi-VN')} xu)`)
                .setStyle(ButtonStyle.Success)
                .setDisabled(game.streak === 0)
        )
    ];
}

function buildHiLoEmbed(game, statusText, statusColor = 0x5865F2) {
    const currentWin = Math.floor(game.bet * game.currentMultiplier);
    const cardHistory = game.history.slice(-6).map(formatHiLoCardLabel).join(` ${emojiForKey('arrow') || '→'} `);
    return new EmbedBuilder()
        .setColor(statusColor)
        .setTitle('🎴 HiLo · Đoán lá bài tiếp theo')
        .setDescription(`${statusText}\n-# Bàn chơi của <@${game.userId}>`)
        .addFields(
            { name: '🃏 Lá bài hiện tại', value: `${formatHiLoCardLabel(game.currentCard.label)} · Điểm: **${game.currentCard.v}**`, inline: false },
            { name: '💰 Tiền cược', value: `**${game.bet.toLocaleString('vi-VN')} xu**`, inline: true },
            { name: '🔥 Chuỗi đoán đúng', value: `**${game.streak} ván** · x${game.currentMultiplier.toFixed(2)}`, inline: true },
            { name: '💵 Có thể thu thưởng', value: `**${currentWin.toLocaleString('vi-VN')} xu**`, inline: false },
            { name: '📜 Sáu lá gần nhất', value: cardHistory || 'Chưa có lịch sử.', inline: false },
        )
        .setFooter({ text: '2 < 3 < … < 10 < J < Q < K < A · Bằng điểm giữ nguyên cược' })
        .setTimestamp();
}

function settleHiLoGame(game) {
    if (!game || game.settled) return null;
    game.settled = true;
    if (game.timeoutHandle) clearTimeout(game.timeoutHandle);
    game.timeoutHandle = null;
    if (highLowGames.get(game.userId) === game) highLowGames.delete(game.userId);
    const winAmount = Math.floor(game.bet * game.currentMultiplier);
    const profit = winAmount - game.bet;
    const userData = getUserData(game.userId);
    userData.balance += winAmount;
    if (profit > 0) {
        recordEconomyIncome(game.userId, game.guildId, profit, 'hilo_win');
        addTransaction(game.userId, 'in', profit, 'Thắng Cao Thấp (Hi-Lo)');
    }
    saveEconomy();
    return { winAmount, profit, userData };
}

function scheduleHiLoTimeout(game, message) {
    if (!game || !message) return;
    if (game.timeoutHandle) clearTimeout(game.timeoutHandle);
    game.timeoutHandle = setTimeout(async () => {
        if (highLowGames.get(game.userId) !== game || game.settled) return;
        const reminder = `⏰ <@${game.userId}> ván Cao Thấp chưa được rút tiền. Hệ thống sẽ tự động chốt sau **10 giây** với cả tiền cược và tiền thưởng hiện tại.`;
        if (message.channel?.send) {
            await message.channel?.send({ content: reminder, allowedMentions: { parse: [], users: [game.userId] } }).catch(() => null);
        }
        const reminderEmbed = buildHiLoEmbed(game, `⚠️ **Nhắc nhở:** Bạn chưa rút tiền. Sau 10 giây hệ thống sẽ tự động chốt **${Math.floor(game.bet * game.currentMultiplier).toLocaleString()} xu**.`, 0xF1C40F);
        await message.edit({ embeds: [reminderEmbed], components: buildHiLoControls(game) }).catch(() => null);
        game.timeoutHandle = setTimeout(async () => {
            if (highLowGames.get(game.userId) !== game || game.settled) return;
            const settled = settleHiLoGame(game);
            if (!settled) return;
            const timeoutEmbed = buildHiLoEmbed(game, `✅ Hệ thống đã tự động chốt sau thời gian nhắc nhở: **+${settled.winAmount.toLocaleString()} xu** (bao gồm cả tiền cược).\n💰 Số dư mới: **${settled.userData.balance.toLocaleString()} xu**`, 0x2ECC71);
            await message.edit({ embeds: [timeoutEmbed], components: [] }).catch(() => null);
        }, 10_000);
    }, 30_000);
    game.timeoutHandle.unref?.();
}

function formatHiLoCardLabel(label) {
    const match = String(label || '').match(/^([2-9]|10|J|Q|K|A)\s+([♠♥♦♣])$/);
    if (!match) return String(label || 'Chưa có lá bài');
    const suits = { '♠': ['spade', 'Bích'], '♥': ['heartsuit', 'Cơ'], '♦': ['diamondsuit', 'Rô'], '♣': ['club', 'Chuồn'] };
    const [key, name] = suits[match[2]];
    // Emoji nằm ngoài code để Discord render ảnh; hạng bài và điểm không đổi.
    return `\`${match[1]}\` ${emojiForKey(key) || name}`;
}

// Cập nhật embed đếm ngược giveaway
async function updateGiveawayEmbed(channel, msgId, gData, ended = false) {
    const msg = await channel.messages.fetch(msgId).catch(() => null);
    if (!msg) return;

    const now = Date.now();
    const remaining = gData.endTime - now;
    const participantCount = (gData.participants || []).length;

    let timeLeft = '';
    if (!ended && remaining > 0) {
        const totalSec = Math.floor(remaining / 1000);
        const d = Math.floor(totalSec / 86400);
        const h = Math.floor((totalSec % 86400) / 3600);
        const m = Math.floor((totalSec % 3600) / 60);
        const s = totalSec % 60;
        timeLeft = [d && `${d} ngày`, h && `${h} giờ`, m && `${m} phút`, `${s} giây`].filter(Boolean).join(' ');
    }

    const embed = new EmbedBuilder()
        .setColor(ended ? '#95A5A6' : '#F1C40F')
        .setTitle(`🎉 ${gData.title}`)
        .setDescription(
            `**🎁 Phần thưởng:** ${gData.prize}\n` +
            `**👥 Số người thắng:** ${gData.winners}\n` +
            `**📅 Kết thúc lúc:** ${formatTimeVN(gData.endTime)}\n\n` +
            (ended
                ? `🏁 **Giveaway đã kết thúc!** Có **${participantCount} người** tham dự.`
                : `⏳ **Thời gian còn lại:** \`${timeLeft}\`\n👥 **Đang tham dự:** ${participantCount} người`)
        )
        .setFooter({ text: ended ? `Kết thúc • Tạo bởi ${gData.createdBy}` : `Bấm 🎉 Tham Gia để tham dự! • Tạo bởi ${gData.createdBy}` })
        .setTimestamp();

    let row;
    if (ended) {
        // Khi kết thúc: hiện nút End (đã kết thúc - disabled) + Reroll + Link hỗ trợ
        row = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`giveaway_join_${msgId}`)
                .setLabel('🏁 Đã kết thúc')
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(true),
            new ButtonBuilder()
                .setCustomId(`giveaway_reroll_${msgId}`)
                .setLabel('🎲 Reroll')
                .setStyle(ButtonStyle.Primary),
            new ButtonBuilder()
                .setLabel('🌐 Máy Chủ Hỗ Trợ')
                .setStyle(ButtonStyle.Link)
                .setURL('https://discord.gg/gBUHY3qph2')
        );
    } else {
        // Đang chạy: nút Tham Gia + End sớm + Link hỗ trợ
        row = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`giveaway_join_${msgId}`)
                .setLabel(`🎉 Tham Gia (${participantCount})`)
                .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
                .setCustomId(`giveaway_end_${msgId}`)
                .setLabel('⏹️ End sớm')
                .setStyle(ButtonStyle.Danger),
            new ButtonBuilder()
                .setLabel('🌐 Máy Chủ Hỗ Trợ')
                .setStyle(ButtonStyle.Link)
                .setURL('https://discord.gg/gBUHY3qph2')
        );
    }

    await msg.edit({ embeds: [embed], components: [row] }).catch(() => null);
}

// -----------------------------------------------------------------
// 🏺 HÀM BÁN ĐỒ CỔ THEO PHẨM CẤP (Dùng chung cho lệnh và nút bấm)
// -----------------------------------------------------------------
function sellArtifactsHelper(targetUser, userId, tier = 'all', guildId = null) {
    const userData = getUserData(userId);
    const inv = userData.inventory || {};
    const normTier = (tier || 'all').toLowerCase().trim();

    let sellTypes = [];
    let tierLabel = '';

    if (normTier === 'thuong' || normTier === 'thường' || normTier === '1' || normTier === 'vechai') {
        sellTypes = ['do_co', 've_chai', 'ca_thuong'];
        tierLabel = 'Thường & Ve chai';
    } else if (normTier === 'hiem' || normTier === 'hiếm' || normTier === '2') {
        sellTypes = ['do_co_2', 'ca_kha', 'ca_hiem'];
        tierLabel = 'Khá & Hiếm';
    } else if (normTier === 'suthi' || normTier === 'sử thi' || normTier === 'st' || normTier === '3') {
        sellTypes = ['do_co_3', 'ca_cuchiem'];
        tierLabel = 'Sử Thi & Cực Hiếm';
    } else if (normTier === 'truyenthuyet' || normTier === 'truyền thuyết' || normTier === 'tt' || normTier === '4') {
        sellTypes = ['do_co_4', 'ca_thanthoai', 'ca_truyenthuyet'];
        tierLabel = 'Truyền Thuyết & Thần Thoại';
    } else if (normTier === "ca" || normTier === "cá" || normTier === "fish") {
        sellTypes = ["ca_thuong", "ca_kha", "ca_hiem", "ca_cuchiem", "ca_thanthoai", "ca_truyenthuyet"];
        tierLabel = "Tất Cả Cá";
    } else if (normTier === "doco" || normTier === "đồ cổ") {
        sellTypes = ["do_co_4", "do_co_3", "do_co_2", "do_co", "ve_chai"];
        tierLabel = "Tất Cả Đồ Cổ";
    } else if (normTier === "khoangsan" || normTier === "quang" || normTier === "kimcuong") {
        sellTypes = ["kim_cuong", "hong_ngoc", "quang_vang", "quang_sat", "da_cuoi"];
        tierLabel = "Khoáng Sản & Kim Cương";
    } else {
        sellTypes = ['do_co_4', 'do_co_3', 'do_co_2', 'do_co', 've_chai', 'ca_thuong', 'ca_kha', 'ca_hiem', 'ca_cuchiem', 'ca_thanthoai', 'ca_truyenthuyet', 'kim_cuong', 'hong_ngoc', 'quang_vang', 'quang_sat', 'da_cuoi'];
        tierLabel = 'Tất cả phẩm cấp';
    }

    let totalItems = 0;
    for (const t of sellTypes) {
        totalItems += (inv[t] || 0);
    }

    if (totalItems <= 0) {
        return { success: false, message: `❌ Bạn không có món đồ nào thuộc phẩm cấp **${tierLabel}** để bán!` };
    }

    let total = 0;
    let soldMsg = [];

    if (sellTypes.includes('do_co_4') && inv.do_co_4) {
        let t = 0; for (let i = 0; i < inv.do_co_4; i++) t += Math.floor(Math.random() * 300001) + 200000;
        total += t; soldMsg.push(`🌟 **${inv.do_co_4}x** Đồ Cổ (Truyền Thuyết) → \`+${t.toLocaleString()} xu\``); delete inv.do_co_4;
    }
    if (sellTypes.includes('do_co_3') && inv.do_co_3) {
        let t = 0; for (let i = 0; i < inv.do_co_3; i++) t += Math.floor(Math.random() * 50001) + 50000;
        total += t; soldMsg.push(`💜 **${inv.do_co_3}x** Đồ Cổ (Sử Thi) → \`+${t.toLocaleString()} xu\``); delete inv.do_co_3;
    }
    if (sellTypes.includes('do_co_2') && inv.do_co_2) {
        let t = 0; for (let i = 0; i < inv.do_co_2; i++) t += Math.floor(Math.random() * 20001) + 15000;
        total += t; soldMsg.push(`💙 **${inv.do_co_2}x** Đồ Cổ (Hiếm) → \`+${t.toLocaleString()} xu\``); delete inv.do_co_2;
    }
    if (sellTypes.includes('do_co') && inv.do_co) {
        let t = 0; for (let i = 0; i < inv.do_co; i++) t += Math.floor(Math.random() * 5001) + 3000;
        total += t; soldMsg.push(`💚 **${inv.do_co}x** Đồ Cổ (Thường) → \`+${t.toLocaleString()} xu\``); delete inv.do_co;
    }
    if (sellTypes.includes('ve_chai') && inv.ve_chai) {
        let t = 0; for (let i = 0; i < inv.ve_chai; i++) t += Math.floor(Math.random() * 2001) + 1000;
        total += t; soldMsg.push(`📦 **${inv.ve_chai}x** Đồ Cũ (Ve chai) → \`+${t.toLocaleString()} xu\``); delete inv.ve_chai;
    }
    if (sellTypes.includes('kim_cuong') && inv.kim_cuong) {
        let t = 0; for (let i = 0; i < inv.kim_cuong; i++) t += Math.floor(Math.random() * 25001) + 25000;
        total += t; soldMsg.push(`💎 **${inv.kim_cuong}x** Kim Cương Thô → \`+${t.toLocaleString()} xu\``); delete inv.kim_cuong;
    }
    if (sellTypes.includes('hong_ngoc') && inv.hong_ngoc) {
        let t = 0; for (let i = 0; i < inv.hong_ngoc; i++) t += Math.floor(Math.random() * 15001) + 15000;
        total += t; soldMsg.push(`🔴 **${inv.hong_ngoc}x** Hồng Ngọc Cổ → \`+${t.toLocaleString()} xu\``); delete inv.hong_ngoc;
    }
    if (sellTypes.includes('quang_vang') && inv.quang_vang) {
        let t = 0; for (let i = 0; i < inv.quang_vang; i++) t += Math.floor(Math.random() * 10001) + 8000;
        total += t; soldMsg.push(`🪙 **${inv.quang_vang}x** Quặng Vàng → \`+${t.toLocaleString()} xu\``); delete inv.quang_vang;
    }
    if (sellTypes.includes('quang_sat') && inv.quang_sat) {
        let t = 0; for (let i = 0; i < inv.quang_sat; i++) t += Math.floor(Math.random() * 4001) + 3000;
        total += t; soldMsg.push(`🪨 **${inv.quang_sat}x** Quặng Sắt → \`+${t.toLocaleString()} xu\``); delete inv.quang_sat;
    }
    if (sellTypes.includes('da_cuoi') && inv.da_cuoi) {
        let t = 0; for (let i = 0; i < inv.da_cuoi; i++) t += Math.floor(Math.random() * 1501) + 1000;
        total += t; soldMsg.push(`🪨 **${inv.da_cuoi}x** Đá Cuội/Thạch Anh → \`+${t.toLocaleString()} xu\``); delete inv.da_cuoi;
    }
    if (sellTypes.includes('ca_truyenthuyet') && inv.ca_truyenthuyet) {
        let t = inv.ca_truyenthuyet * 200000;
        total += t; soldMsg.push(`🧜‍♀️ **${inv.ca_truyenthuyet}x** Tiên Cá (Truyền Thuyết) → \`+${t.toLocaleString()} xu\``); delete inv.ca_truyenthuyet;
    }
    if (sellTypes.includes('ca_thanthoai') && inv.ca_thanthoai) {
        let t = inv.ca_thanthoai * 50000;
        total += t; soldMsg.push(`🐬 **${inv.ca_thanthoai}x** Cá Heo Hồng (Thần Thoại) → \`+${t.toLocaleString()} xu\``); delete inv.ca_thanthoai;
    }
    if (sellTypes.includes('ca_cuchiem') && inv.ca_cuchiem) {
        let t = inv.ca_cuchiem * 15000;
        total += t; soldMsg.push(`🦈 **${inv.ca_cuchiem}x** Cá Mập Con (Cực Hiếm) → \`+${t.toLocaleString()} xu\``); delete inv.ca_cuchiem;
    }
    if (sellTypes.includes('ca_hiem') && inv.ca_hiem) {
        let t = inv.ca_hiem * 8000;
        total += t; soldMsg.push(`🐡 **${inv.ca_hiem}x** Cá Ngừ Đại Dương (Hiếm) → \`+${t.toLocaleString()} xu\``); delete inv.ca_hiem;
    }
    if (sellTypes.includes('ca_kha') && inv.ca_kha) {
        let t = inv.ca_kha * 3000;
        total += t; soldMsg.push(`🐠 **${inv.ca_kha}x** Cá Hồi (Khá) → \`+${t.toLocaleString()} xu\``); delete inv.ca_kha;
    }
    if (sellTypes.includes('ca_thuong') && inv.ca_thuong) {
        let t = 0; for(let i=0; i<inv.ca_thuong; i++) t += Math.floor(Math.random() * 501) + 1000;
        total += t; soldMsg.push(`🐟 **${inv.ca_thuong}x** Cá Thường (Bảy màu/Rô phi) → \`+${t.toLocaleString()} xu\``); delete inv.ca_thuong;
    }

    userData.balance += total;
    addTransaction(userId, 'in', total, `Bán vật phẩm (${tierLabel})`);
    recordEconomyIncome(userId, guildId, total, 'sell_items');
    saveEconomy();

    return {
        success: true,
        total,
        soldMsg,
        balance: userData.balance,
        message: `💰 **ĐÃ BÁN VẬT PHẨM [${tierLabel.toUpperCase()}] THÀNH CÔNG!**\n\n${soldMsg.join('\n')}\n\n🎉 **Thu về tổng cộng:** \`+${total.toLocaleString()} xu\` (Số dư mới: \`${userData.balance.toLocaleString()} xu\`)`
    };
}

// Bỏ phụ thuộc vào guildId để dữ liệu đồng bộ ở mọi server có bot
function getUserData(userId) {
    if (!economyData[userId]) {
        economyData[userId] = {
            userId: userId,
            xp: 0,
            level: 0,
            balance: 100,
            lastDaily: ""
        };
        saveEconomy();
    }
    return economyData[userId];
}

const DAILY_QUESTS = Object.freeze([
    { type: 'chat', target: 5, reward: 5000, label: 'Gửi 5 tin nhắn trong server' },
    { type: 'daily', target: 1, reward: 7000, label: 'Điểm danh bằng lệnh `midaily`' },
    { type: 'feed', target: 1, reward: 8000, label: 'Cho thú cưng ăn 1 lần' },
    { type: 'harvest', target: 1, reward: 10000, label: 'Thu hoạch 1 ô cây trong nông trại' }
]);

function dailyQuestDateKey() {
    return nowVN().toISOString().slice(0, 10);
}

function dailyQuestHash(value) {
    let hash = 0;
    for (const char of String(value || '')) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    return hash;
}

function ensureDailyQuest(userId, userData = getUserData(userId)) {
    const dateKey = dailyQuestDateKey();
    if (!userData.dailyQuest || userData.dailyQuest.dateKey !== dateKey) {
        const template = DAILY_QUESTS[dailyQuestHash(`${userId}:${dateKey}`) % DAILY_QUESTS.length];
        userData.dailyQuest = {
            dateKey,
            type: template.type,
            target: template.target,
            progress: 0,
            reward: template.reward,
            claimed: false
        };
        saveEconomy();
    }
    return userData.dailyQuest;
}

function dailyQuestTemplate(quest) {
    return DAILY_QUESTS.find(item => item.type === quest?.type) || DAILY_QUESTS[0];
}

function dailyQuestText(quest) {
    const template = dailyQuestTemplate(quest);
    const status = quest.claimed ? 'Đã nhận thưởng' : quest.progress >= quest.target ? 'Đã hoàn thành · dùng `minhiemvu nhan` để nhận' : 'Đang thực hiện';
    return `🎯 **Nhiệm vụ hôm nay:** ${template.label}\n📊 Tiến độ: **${Math.min(quest.progress, quest.target)}/${quest.target}**\n💰 Thưởng: **${quest.reward.toLocaleString()} xu**\n📌 Trạng thái: ${status}`;
}

function advanceDailyQuest(userId, type, amount = 1) {
    const userData = getUserData(userId);
    const quest = ensureDailyQuest(userId, userData);
    if (quest.type !== type || quest.claimed || quest.progress >= quest.target) return quest;
    quest.progress = Math.min(quest.target, quest.progress + Math.max(1, Number(amount) || 1));
    saveEconomy();
    return quest;
}

function claimDailyQuest(userId, guildId = null) {
    const userData = getUserData(userId);
    const quest = ensureDailyQuest(userId, userData);
    if (quest.claimed) return { ok: false, quest, message: 'Bạn đã nhận thưởng nhiệm vụ hôm nay rồi.' };
    if (quest.progress < quest.target) return { ok: false, quest, message: 'Bạn chưa hoàn thành nhiệm vụ hôm nay.' };
    quest.claimed = true;
    userData.balance += quest.reward;
    recordEconomyIncome(userId, guildId, quest.reward, 'daily_quest');
    addTransaction(userId, 'in', quest.reward, 'Thưởng nhiệm vụ hằng ngày');
    saveEconomy();
    return { ok: true, quest, reward: quest.reward };
}

// -----------------------------------------------------------------
// 🌾 HỆ THỐNG NÔNG TRẠI (MIMI FARM GAME)
// -----------------------------------------------------------------
const FARM_CROPS = {
    lua_mi: {
        id: 'lua_mi',
        name: 'Lúa Mì',
        emoji: '🌾',
        seedEmoji: '🌱',
        seedPrice: 500,
        harvestPrice: 2000,
        waterCooldownMs: 3 * 60 * 1000, // 3 phút
        witherGraceMs: 6 * 60 * 1000,   // Quá 6 phút không tưới -> héo
        totalWatersNeeded: 3,
        description: 'Lúa mì lớn nhanh, thích hợp cho nông dân mới vào nghề.'
    },
    ca_chua: {
        id: 'ca_chua',
        name: 'Cà Chua',
        emoji: '🍅',
        seedEmoji: '🌱',
        seedPrice: 2000,
        harvestPrice: 8000,
        waterCooldownMs: 10 * 60 * 1000, // 10 phút
        witherGraceMs: 20 * 60 * 1000,   // Quá 20 phút không tưới -> héo
        totalWatersNeeded: 3,
        description: 'Cà chua mọng nước, thơm ngon, thu nhập ổn định.'
    },
    bap: {
        id: 'bap',
        name: 'Bắp Ngô',
        emoji: '🌽',
        seedEmoji: '🌱',
        seedPrice: 5000,
        harvestPrice: 20000,
        waterCooldownMs: 20 * 60 * 1000, // 20 phút
        witherGraceMs: 40 * 60 * 1000,   // Quá 40 phút không tưới -> héo
        totalWatersNeeded: 3,
        description: 'Bắp ngô vàng óng, béo ngậy, giá trị kinh tế cao.'
    },
    dau_tay: {
        id: 'dau_tay',
        name: 'Dâu Tây',
        emoji: '🍓',
        seedEmoji: '🌱',
        seedPrice: 15000,
        harvestPrice: 65000,
        waterCooldownMs: 45 * 60 * 1000, // 45 phút
        witherGraceMs: 90 * 60 * 1000,   // Quá 90 phút không tưới -> héo
        totalWatersNeeded: 3,
        description: 'Dâu tây đỏ rực ngọt ngào, nông sản thượng hạng.'
    },
    dua_hau: {
        id: 'dua_hau',
        name: 'Dưa Hấu Khổng Lồ',
        emoji: '🍉',
        seedEmoji: '🌱',
        seedPrice: 40000,
        harvestPrice: 180000,
        waterCooldownMs: 90 * 60 * 1000, // 1.5 tiếng
        witherGraceMs: 180 * 60 * 1000,  // Quá 3 tiếng không tưới -> héo
        totalWatersNeeded: 3,
        description: 'Dưa hấu siêu to khổng lồ, làm giàu cực nhanh.'
    },
    cay_vang: {
        id: 'cay_vang',
        name: 'Cây Tiền Vàng Hoàng Kim',
        emoji: '🌟',
        seedEmoji: '✨',
        seedPrice: 100000,
        harvestPrice: 450000,
        waterCooldownMs: 180 * 60 * 1000, // 3 tiếng
        witherGraceMs: 360 * 60 * 1000,   // Quá 6 tiếng không tưới -> héo
        totalWatersNeeded: 3,
        description: 'Cây thần thoại sinh ra những đồng tiền vàng lấp lánh!'
    }
};

const PLOT_UPGRADE_PRICES = {
    2: 10000,
    3: 30000,
    4: 75000,
    5: 150000,
    6: 300000,
    7: 600000,
    8: 1200000,
    9: 2500000
};
const MAX_FARM_PLOTS = 9;

function formatDurationSec(sec) {
    if (sec <= 0) return '0s';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return `${h}h ${m}m ${s}s`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
}

function getFarmData(userId) {
    const userData = getUserData(userId);
    if (!userData.farm) {
        userData.farm = {
            plotsCount: 1,
            plots: [
                { id: 0, crop: null, waterCount: 0, plantedAt: null, lastWateredAt: null, withered: false }
            ],
            inventory: {
                seeds: {},
                harvest: {}
            }
        };
        saveEconomy();
    }
    if (!userData.farm.plotsCount) userData.farm.plotsCount = 1;
    if (!Array.isArray(userData.farm.plots)) userData.farm.plots = [];
    while (userData.farm.plots.length < userData.farm.plotsCount) {
        userData.farm.plots.push({
            id: userData.farm.plots.length,
            crop: null,
            waterCount: 0,
            plantedAt: null,
            lastWateredAt: null,
            withered: false
        });
    }
    if (!userData.farm.inventory) userData.farm.inventory = { seeds: {}, harvest: {} };
    if (!userData.farm.inventory.seeds) userData.farm.inventory.seeds = {};
    if (!userData.farm.inventory.harvest) userData.farm.inventory.harvest = {};
    return userData.farm;
}

function updatePlotStatus(plot) {
    if (!plot.crop) return plot;
    if (plot.withered) return plot;
    if (plot.waterCount >= 3) return plot;

    const cropInfo = FARM_CROPS[plot.crop];
    if (!cropInfo) return plot;

    const now = Date.now();
    if (plot.waterCount === 0) {
        if (now - plot.plantedAt > cropInfo.witherGraceMs) {
            plot.withered = true;
        }
        return plot;
    }

    const elapsed = now - plot.lastWateredAt;
    const cooldown = cropInfo.waterCooldownMs;
    const witherTime = cooldown + cropInfo.witherGraceMs;

    if (elapsed > witherTime) {
        plot.withered = true;
    }
    return plot;
}

function buildFarmPayload(user, userData) {
    const farm = getFarmData(user.id);
    let totalSeeds = 0;
    for (const s in farm.inventory.seeds) totalSeeds += farm.inventory.seeds[s] || 0;
    let totalHarvest = 0;
    let estimatedHarvestValue = 0;
    for (const h in farm.inventory.harvest) {
        const count = farm.inventory.harvest[h] || 0;
        totalHarvest += count;
        if (FARM_CROPS[h]) estimatedHarvestValue += count * FARM_CROPS[h].harvestPrice;
    }

    const plotsDesc = [];
    let hasWithered = false;
    let hasReadyToWater = false;
    let hasReadyToHarvest = false;
    let hasEmptyPlot = false;

    const now = Date.now();
    const icon = key => emojiForKey(key) || '';
    const cropIcons = { lua_mi: 'wheat', ca_chua: 'tomato', bap: 'corn', dau_tay: 'strawberry', dua_hau: 'watermelon', cay_vang: 'star' };

    farm.plots.forEach((plot, index) => {
        updatePlotStatus(plot);
        const plotNum = index + 1;
        if (!plot.crop) {
            hasEmptyPlot = true;
            plotsDesc.push(`### ${icon('home')} Ô ${plotNum} · Đất trống\n${icon('farm')} **Sẵn sàng gieo hạt**\n-# Chọn hạt giống từ kho để bắt đầu.`);
            return;
        }

        const cropInfo = FARM_CROPS[plot.crop] || { name: plot.crop, emoji: '🌱' };
        if (plot.withered) {
            hasWithered = true;
            plotsDesc.push(`### ${icon(cropIcons[plot.crop] || 'farm')} Ô ${plotNum} · ${cropInfo.name}\n${icon('wilted')} **Cây đã héo**\n-# Dọn cây héo để dành chỗ cho vụ mới.`);
            return;
        }

        if (plot.waterCount >= 3) {
            hasReadyToHarvest = true;
            plotsDesc.push(`### ${icon(cropIcons[plot.crop] || 'farm')} Ô ${plotNum} · ${cropInfo.name}\n${icon('check')} **Sẵn sàng thu hoạch** · Đã tưới 3/3 lần\n-# Thu hoạch để chuyển nông sản vào kho.`);
            return;
        }

        const waterStatus = `${icon('water')} Đã tưới **${plot.waterCount}/3 lần**`;
        if (plot.waterCount === 0) {
            hasReadyToWater = true;
            const timeLeft = Math.max(0, (plot.plantedAt + cropInfo.witherGraceMs) - now);
            plotsDesc.push(`### ${icon(cropIcons[plot.crop] || 'farm')} Ô ${plotNum} · ${cropInfo.name}\n${waterStatus} · **Cần tưới lần đầu**\n-# Héo sau ${formatDurationSec(Math.ceil(timeLeft / 1000))} nếu chưa tưới.`);
            return;
        }

        const elapsed = now - plot.lastWateredAt;
        const cooldown = cropInfo.waterCooldownMs;
        if (elapsed < cooldown) {
            const waitLeft = Math.ceil((cooldown - elapsed) / 1000);
            plotsDesc.push(`### ${icon(cropIcons[plot.crop] || 'farm')} Ô ${plotNum} · ${cropInfo.name}\n${waterStatus} · **Đang lớn**\n-# ${icon('hourglass')} Có thể tưới tiếp sau ${formatDurationSec(waitLeft)}.`);
        } else {
            hasReadyToWater = true;
            const witherTime = cooldown + cropInfo.witherGraceMs;
            const timeLeft = Math.max(0, witherTime - elapsed);
            plotsDesc.push(`### ${icon(cropIcons[plot.crop] || 'farm')} Ô ${plotNum} · ${cropInfo.name}\n${waterStatus} · **Đến lượt tưới tiếp**\n-# Héo sau ${formatDurationSec(Math.ceil(timeLeft / 1000))} nếu chưa tưới.`);
        }
    });

    const row1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('farm_water').setLabel('💧 Tưới cây').setStyle(ButtonStyle.Success).setDisabled(!hasReadyToWater),
        new ButtonBuilder().setCustomId('farm_plant_menu').setLabel('🌱 Gieo hạt').setStyle(ButtonStyle.Primary).setDisabled(!hasEmptyPlot || totalSeeds === 0),
        new ButtonBuilder().setCustomId('farm_harvest').setLabel('🌾 Thu hoạch').setStyle(ButtonStyle.Success).setDisabled(!hasReadyToHarvest)
    );

    const row2 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('farm_clear_withered').setLabel('🧹 Dọn cây héo').setStyle(ButtonStyle.Danger).setDisabled(!hasWithered),
        new ButtonBuilder().setCustomId('farm_shop').setLabel('🏪 Hạt giống & Đất').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('farm_sell_all').setLabel(`🧺 Bán nông sản (${totalHarvest})`).setStyle(ButtonStyle.Primary).setDisabled(totalHarvest === 0),
        new ButtonBuilder().setCustomId('farm_refresh').setLabel('🔄 Làm mới').setStyle(ButtonStyle.Secondary)
    );

    const garden = new ContainerBuilder().setId(910400).setAccentColor(0x84CC16)
        .addSectionComponents(new SectionBuilder()
            .addTextDisplayComponents(new TextDisplayBuilder().setContent(`## ${icon('wheat')} Nhật ký nông trại\n**${farm.plots.length}/${MAX_FARM_PLOTS} ô đất** · Vườn của ${user.username}`))
            .setThumbnailAccessory(new ThumbnailBuilder().setURL(user.displayAvatarURL({ dynamic: true }))))
        .addSeparatorComponents(new SeparatorBuilder().setDivider(true));
    for (const plot of plotsDesc) garden.addTextDisplayComponents(new TextDisplayBuilder().setContent(plot));
    garden.addSeparatorComponents(new SeparatorBuilder().setDivider(true)).addActionRowComponents(row1);

    const storage = new ContainerBuilder().setId(910401).setAccentColor(0x84CC16)
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(
            `### ${icon('basket')} Ví & Kho nông sản\n` +
            `${icon('coin')} **${userData.balance.toLocaleString('vi-VN')} xu** trong ví\n` +
            `${icon('farm')} **${totalSeeds} hạt giống** · ${icon('basket')} **${totalHarvest} nông sản**\n` +
            `-# Giá trị nông sản ước tính: ${estimatedHarvestValue.toLocaleString('vi-VN')} xu.`))
        .addSeparatorComponents(new SeparatorBuilder().setDivider(true))
        .addActionRowComponents(row2)
        .addTextDisplayComponents(new TextDisplayBuilder().setContent('-# Tưới đủ 3 lần đúng hạn để thu hoạch. Dùng Làm mới để xem thời gian hiện tại.'));
    return { components: [garden, storage], flags: MessageFlags.IsComponentsV2,
        mimiUi: { kind: 'farm', curated: true }, allowedMentions: { parse: [] } };
}

// -----------------------------------------------------------------
// Lưu transcript và gửi archive trước khi xoá; lỗi gửi không được làm mất phòng.
// Khoá theo channel để hai nút/timer cùng đóng chỉ tạo một bản lưu và một lần xoá.
function closeAndArchiveTicket(channel, guild, userWhoClosed, gConfig, creatorId) {
    if (ticketCloseJobs.has(channel.id)) return ticketCloseJobs.get(channel.id);
    const job = (async () => {
        const state = getTicketState(channel.id);
        const ownerId = state?.creatorId || (/^\d{17,20}$/.test(String(creatorId || '')) ? creatorId : null);
        const closedBy = userWhoClosed?.tag || (typeof userWhoClosed === 'string' ? userWhoClosed : 'Hệ thống');
        let backupPath;
        let stage = 'history';
        try {
            const me = guild.members.me || await guild.members.fetchMe();
            const permissions = channel.permissionsFor(me);
            if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
                throw new Error('Bot thiếu quyền xem kênh hoặc đọc lịch sử ticket.');
            }
            const transcript = await captureTicketTranscript(channel, {
                guildName: guild.name, creatorId: ownerId, closedBy, formatTime: formatTimeVN
            });
            stage = 'backup';
            backupPath = await persistTicketTranscript(path.join(__dirname, 'data', 'ticket-transcripts'), guild.id, channel.id, transcript);
            stage = 'archive';
            const archiveId = gConfig.ticketArchiveChannelId;
            if (!archiveId || archiveId === channel.id) throw new Error('Kênh lưu trữ ticket chưa được cấu hình đúng.');
            const archive = guild.channels.cache.get(archiveId) || await guild.channels.fetch(archiveId);
            if (!archive || typeof archive.send !== 'function' || (archive.guild?.id && archive.guild.id !== guild.id)) {
                throw new Error('Không tìm thấy kênh lưu trữ ticket của máy chủ.');
            }
            const files = buildTranscriptFiles(transcript);
            let archiveMessage;
            for (const [index, file] of files.entries()) {
                archiveMessage = await archive.send({
                    content: 'Bản transcript ticket #' + channel.name + ' • Đóng bởi: ' + closedBy + (files.length > 1 ? ' • Phần ' + (index + 1) + '/' + files.length : ''),
                    files: [file], allowedMentions: { parse: [] }
                });
                if (!archiveMessage?.id) throw new Error('Kênh lưu trữ chưa xác nhận nhận transcript.');
            }
            let dmDelivered = false;
            if (ownerId) {
                try {
                    const targetUser = await client.users.fetch(ownerId);
                    for (const [index, file] of files.entries()) {
                        await targetUser.send({
                            content: 'Bản transcript ticket #' + channel.name + ' tại máy chủ ' + guild.name + '.' + (files.length > 1 ? ' Phần ' + (index + 1) + '/' + files.length : ''),
                            files: [file], allowedMentions: { parse: [] }
                        });
                    }
                    dmDelivered = true;
                } catch (err) {
                    console.warn('[Ticket] Không gửi được transcript qua DM, ticket=' + channel.id + ', code=' + (err.code || 'unknown') + ': ' + err.message);
                    await archive.send({ content: 'Transcript đã được lưu. Không gửi được DM cho người mở ticket ' + ownerId + '; thành viên có thể đang chặn DM từ máy chủ.', allowedMentions: { parse: [] } }).catch(err => console.warn('[Ticket] Không gửi được trạng thái DM:', err.message));
                }
            } else console.warn('[Ticket] Chưa xác định người mở ticket ' + channel.id + '; giữ transcript tại kênh lưu trữ.');
            stage = 'history-check';
            const latestMessages = await channel.messages.fetch({ limit: 1 });
            if (!latestMessages || typeof latestMessages.values !== 'function') {
                throw new Error('Không kiểm tra được tin nhắn mới trước khi đóng ticket; đã giữ nguyên phòng.');
            }
            const latestMessage = Array.from(latestMessages.values())[0];
            const snapshotId = transcript.latestMessageId;
            if ((snapshotId !== null && !/^\d{17,20}$/.test(String(snapshotId || '')))
                || (latestMessage && !/^\d{17,20}$/.test(String(latestMessage.id || '')))) {
                throw new Error('Không xác định được mốc lịch sử trước khi đóng ticket; đã giữ nguyên phòng.');
            }
            if (latestMessage && (snapshotId === null || BigInt(latestMessage.id) > BigInt(snapshotId))) {
                throw new Error('Có tin nhắn mới trong lúc lưu transcript; đã giữ nguyên ticket để không mất nội dung mới.');
            }
            if (ticketTimeouts.has(channel.id)) {
                clearTimeout(ticketTimeouts.get(channel.id));
                ticketTimeouts.delete(channel.id);
            }
            stage = 'delete';
            await channel.delete('Đóng ticket sau khi đã lưu và gửi transcript');
            console.log('[Ticket] Đã lưu và đóng ticket=' + channel.id + ', archive=' + archiveMessage.id + ', dm=' + dmDelivered);
            return { closed: true, archived: true, dmDelivered, backupPath };
        } catch (err) {
            console.error('[Ticket] Giữ nguyên phòng ' + channel.id + ': không thể hoàn tất lưu trữ/đóng ticket, code=' + (err.code || 'unknown') + ': ' + err.message);
            return { closed: false, error: err.message, failedStage: stage, backupPath };
        }
    })().finally(() => { if (ticketCloseJobs.get(channel.id) === job) ticketCloseJobs.delete(channel.id); });
    ticketCloseJobs.set(channel.id, job);
    return job;
}

function scheduleTicketClose(channel, guild, gConfig, state) {
    if (ticketTimeouts.has(channel.id)) {
        clearTimeout(ticketTimeouts.get(channel.id));
        ticketTimeouts.delete(channel.id);
    }
    if (state.status === 'claimed' || !Number.isFinite(state.expiresAtMs)) return;
    const timer = setTimeout(async () => {
        if (ticketTimeouts.get(channel.id) !== timer) return;
        ticketTimeouts.delete(channel.id);
        const stillWaiting = () => {
            const current = getTicketState(channel.id);
            return current && current.status === state.status && current.creatorId === state.creatorId && current.expiresAtMs === state.expiresAtMs;
        };
        if (!stillWaiting()) return;
        try {
            const currentChannel = guild.channels.cache.get(channel.id) || await guild.channels.fetch(channel.id);
            if (!currentChannel || !stillWaiting()) return;
            const reason = state.status === 'cooldown' ? 'Hết hạn chờ 12 giờ sau hủy nhận ca' : 'Hết hạn chờ nhận ca 24 giờ';
            await closeAndArchiveTicket(currentChannel, guild, reason, gConfig, state.creatorId);
        } catch (err) { console.error('[Ticket] Không kiểm tra được ticket đến hạn ' + channel.id + ':', err.message); }
    }, Math.max(0, state.expiresAtMs - Date.now()));
    timer.unref?.();
    ticketTimeouts.set(channel.id, timer);
}

async function scanAndRescueTickets(guild, gConfig) {
    const ticketChannels = guild.channels.cache.filter(ch => ch.type === ChannelType.GuildText &&
        ch.id !== gConfig.ticketControlChannelId && ch.id !== gConfig.ticketArchiveChannelId &&
        ((ch.parentId === gConfig.ticketCategoryId && (ch.name.startsWith('🎫') || ch.name.includes('ticket-'))) ||
        createdChannels.some(entry => entry.guildId === guild.id && entry.channelId === ch.id && entry.ticket)));
    for (const [, channel] of ticketChannels) {
        if (ticketTimeouts.has(channel.id) || ticketCloseJobs.has(channel.id)) continue;
        try {
            const originalState = getTicketState(channel.id);
            const state = await resolveTicketState(channel, { botId: client.user.id, savedState: originalState });
            // Claim/reject có thể hoàn tất trong khi đang đọc lịch sử của ticket cũ.
            if (ticketTimeouts.has(channel.id) || ticketCloseJobs.has(channel.id)) continue;
            const latest = getTicketState(channel.id);
            if (JSON.stringify(latest) !== JSON.stringify(originalState)) continue;
            if (!state) {
                console.warn('[Ticket] Chưa xác định trạng thái phòng ' + channel.id + '; giữ nguyên, không tự xoá.');
                continue;
            }
            const saved = originalState || saveTicketState(channel.id, guild.id, state);
            scheduleTicketClose(channel, guild, gConfig, saved);
        } catch (err) { console.error('[Ticket] Không thể phục hồi lịch ticket ' + channel.id + '; giữ nguyên phòng:', err.message); }
    }
}

// -----------------------------------------------------------------
// 🧹 HÀM XỬ LÝ: XÓA SẠCH SẼ TOÀN BỘ TIN NHẮN BOT (BAO GỒM BẢNG NÚT CŨ)
// -----------------------------------------------------------------
async function clearBotMessages(channel) {
    if (!channel) return;
    try {
        const fetched = await channel.messages.fetch({ limit: 100 }).catch(() => null);
        if (!fetched) return;
        
        const botMsgs = fetched.filter(m => m.author.id === client.user.id);
        
        for (const [_, msg] of botMsgs) {
            await msg.delete().catch(() => null);
        }
    } catch (e) {
        console.error(`Không thể lọc tin nhắn cũ trong kênh ${channel.name}:`, e.message);
    }
}

// -----------------------------------------------------------------
// 📋 KÊNH NHẬT KÝ QUẢN TRỊ — Kênh riêng chỉ Admin thấy được, ghi lại
// kick/ban/mute, tin nhắn bị sửa/xóa, đổi biệt danh/tên/avatar.
// -----------------------------------------------------------------
async function getOrCreateModLogChannel(guild, gConfig) {
    if (!gConfig.isModLogSetup) return null;

    if (gConfig.modLogChannelId) {
        const existing = guild.channels.cache.get(gConfig.modLogChannelId);
        if (existing) return existing;
    }

    try {
        const chan = await guild.channels.create({
            name: '📋-nhật-ký-quản-trị',
            type: ChannelType.GuildText,
            topic: 'Nhật ký quản trị — chỉ Admin xem được. Tự động ghi kick/ban/mute, tin nhắn sửa/xóa, đổi tên/avatar.',
            permissionOverwrites: [
                { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
                { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks] }
            ]
        });
        gConfig.modLogChannelId = chan.id;
        saveConfig();
        return chan;
    } catch (err) {
        console.error('❌ [ModLog] Không thể tạo kênh nhật ký:', err.message);
        return null;
    }
}

client.on('channelCreate', async channel => {
    if (!channel.guild) return;
    const gConfig = getGuildConfig(channel.guild.id);
    if (!gConfig.isModLogSetup || !gConfig.modLogChanChannelId) return;
    // Ignore ticket/voice automatically created
    if (channel.name.includes('ticket') || channel.name.includes('phòng')) return;
    
    const embed = new EmbedBuilder().setColor('#2ECC71').setTitle('📁 Kênh Mới Được Tạo').setDescription(`Kênh: ${channel.name} (${channel.id})`).setTimestamp();
    const logChan = channel.guild.channels.cache.get(gConfig.modLogChanChannelId);
    if (logChan) logChan.send(embedToV2Payload(embed)).catch(()=>null);
});

client.on('channelDelete', async channel => {
    if (!channel.guild) return;
    const gConfig = getGuildConfig(channel.guild.id);
    if (!gConfig.isModLogSetup || !gConfig.modLogChanChannelId) return;
    if (channel.name.includes('ticket') || channel.name.includes('phòng')) return;
    
    const embed = new EmbedBuilder().setColor('#E74C3C').setTitle('📁 Kênh Bị Xoá').setDescription(`Kênh: ${channel.name}`).setTimestamp();
    const logChan = channel.guild.channels.cache.get(gConfig.modLogChanChannelId);
    if (logChan) logChan.send(embedToV2Payload(embed)).catch(()=>null);
});

client.on('guildMemberUpdate', async (oldMember, newMember) => {
    const gConfig = getGuildConfig(newMember.guild.id);
    if (!gConfig.isModLogSetup || !gConfig.modLogRoleChannelId) return;
    
    const oldRoles = oldMember.roles.cache;
    const newRoles = newMember.roles.cache;
    if (oldRoles.size === newRoles.size) return;
    
    const addedRoles = newRoles.filter(role => !oldRoles.has(role.id));
    const removedRoles = oldRoles.filter(role => !newRoles.has(role.id));
    
    if (addedRoles.size === 0 && removedRoles.size === 0) return;
    
    const embed = new EmbedBuilder().setColor('#3498DB').setTitle('🎭 Thay Đổi Vai Trò (Role)').setAuthor({name: newMember.user.tag, iconURL: newMember.user.displayAvatarURL()}).setTimestamp();
    let desc = `<@${newMember.id}>`;
    if (addedRoles.size > 0) desc += `\n**+ Thêm:** ${addedRoles.map(r => r.name).join(', ')}`;
    if (removedRoles.size > 0) desc += `\n**- Gỡ:** ${removedRoles.map(r => r.name).join(', ')}`;
    
    embed.setDescription(desc);
    const logChan = newMember.guild.channels.cache.get(gConfig.modLogRoleChannelId);
    if (logChan) logChan.send(embedToV2Payload(embed)).catch(()=>null);
});

// Replace sendModLog calls to use modLogMsgChannelId for messages
// We will just patch the sendModLog function directly
async function sendModLog(guild, gConfig, payload) {
    if (!gConfig.isModLogSetup) return;
    const chan = await getOrCreateModLogChannel(guild, gConfig);
    if (!chan) return;
    // Chuẩn hoá về Components V2: nếu payload truyền vào theo kiểu embed cũ thì
    // tự chuyển sang container V2 cho giao diện đồng bộ, cao cấp.
    let finalPayload = payload;
    if (payload && Array.isArray(payload.embeds) && payload.embeds.length > 0) {
        finalPayload = embedToV2Payload(payload.embeds[0], {
            components: payload.components,
            allowedMentions: payload.allowedMentions
        });
    }
    chan.send(finalPayload).catch(() => null);
}

// -----------------------------------------------------------------
// ⏱️ LEO THANG THỜI GIAN MUTE — 1 PHÚT → 7 NGÀY QUA 5 LẦN
// Dùng CHUNG 1 bộ đếm (gConfig.modHistory[id].muteCount) cho cả /mute thủ
// công của Admin lẫn mute tự động (vi phạm từ cấm...). Từ lần thứ 6 trở đi
// giữ nguyên mức tối đa 7 ngày.
// -----------------------------------------------------------------
const MUTE_ESCALATION_MS = [
    60 * 1000,                  // Lần 1: 1 phút
    60 * 60 * 1000,             // Lần 2: 1 giờ
    24 * 60 * 60 * 1000,        // Lần 3: 1 ngày
    3 * 24 * 60 * 60 * 1000,    // Lần 4: 3 ngày
    7 * 24 * 60 * 60 * 1000     // Lần 5 (và các lần sau): 7 ngày
];
const MUTE_ESCALATION_LABEL = ['1 phút', '1 giờ', '1 ngày', '3 ngày', '7 ngày'];

function getEscalatedMuteMs(previousMuteCount) {
    const idx = Math.min(previousMuteCount, MUTE_ESCALATION_MS.length - 1);
    return { ms: MUTE_ESCALATION_MS[idx], stage: idx + 1, label: MUTE_ESCALATION_LABEL[idx] };
}

// -----------------------------------------------------------------
// 🔁 GỠ XÁC THỰC TRƯỚC KHI MUTE
// Admin bật tùy chọn này trong /setup (phần xác thực) để mỗi khi 1 thành
// viên bị mute (thủ công hoặc tự động), bot sẽ thu hồi role Đã Xác Thực và
// cấp lại role Chưa Xác Thực cho họ (bỏ qua nếu mục tiêu là bot).
// -----------------------------------------------------------------
async function unverifyBeforeMute(guild, gConfig, targetMember) {
    if (!gConfig.unverifyOnMute) return;
    if (targetMember.user.bot) return; // trừ bot
    if (!gConfig.verifiedRoleId || !gConfig.unverifiedRoleId) return;

    if (targetMember.roles.cache.has(gConfig.verifiedRoleId)) {
        await targetMember.roles.remove(gConfig.verifiedRoleId).catch(() => null);
    }
    if (!targetMember.roles.cache.has(gConfig.unverifiedRoleId)) {
        await targetMember.roles.add(gConfig.unverifiedRoleId).catch(() => null);
    }
}

// -----------------------------------------------------------------
// 🚫 HỆ THỐNG TỪ CẤM
// Admin gõ trực tiếp vào kênh quản lý (gConfig.bannedWordsChannelId) để
// thêm/xóa từ cấm. Bot dò toàn bộ tin nhắn trong server, xóa + cảnh cáo +
// tự mute (leo thang) khi phát hiện từ cấm.
// -----------------------------------------------------------------
// -----------------------------------------------------------------
// ⚖️ LỊCH SỬ KỶ LUẬT + TỰ ĐỘNG LEO THANG
// Cứ mỗi 5 lần Mute -> tự động Kick. Cứ mỗi 5 lần Kick -> tự động Ban.
// -----------------------------------------------------------------
// -----------------------------------------------------------------
// 📢 MÔ TẢ LỖI LEO THANG (Mute/Kick/Ban thất bại do quyền/role bot)
// Dùng chung cho bộ lọc từ cấm tự động và lệnh /canhcao thủ công.
// -----------------------------------------------------------------
function describeEscalationFailures(actionResult, targetTag) {
    const messages = [];
    const muteErr = actionResult?.muteResult?.error;
    const kickErr = actionResult?.muteResult?.kickResult?.error || actionResult?.kickResult?.error;
    const banErr = actionResult?.muteResult?.banResult?.error || actionResult?.kickResult?.banResult?.error || actionResult?.banResult?.error;

    if (muteErr) {
        const reasonText = muteErr === 'not_moderatable'
            ? 'Bot không đủ quyền/role để mute thành viên này (role bot đang thấp hơn hoặc bằng role thành viên, hoặc thiếu quyền "Timeout Members").'
            : `Discord từ chối yêu cầu mute: ${actionResult.muteResult.message || 'lỗi không xác định'}.`;
        messages.push(`⚠️ **Tự động Mute thất bại!** ${targetTag} — ${reasonText}\n👉 Kéo role bot lên **cao hơn** role thành viên này và đảm bảo bot có quyền **Timeout Members**.`);
    }
    if (kickErr) {
        const reasonText = kickErr === 'not_kickable'
            ? 'Bot không đủ quyền/role để kick thành viên này (role bot đang thấp hơn hoặc bằng role thành viên, hoặc thiếu quyền "Kick Members").'
            : kickErr === 'member_not_found'
                ? 'Thành viên có thể đã rời server trước khi bot kịp kick.'
                : `Discord từ chối yêu cầu kick.`;
        messages.push(`⚠️ **Tự động Kick thất bại!** ${targetTag} — ${reasonText}\n👉 Kéo role bot lên **cao hơn** role thành viên này và đảm bảo bot có quyền **Kick Members**.`);
    }
    if (banErr) {
        messages.push(`⚠️ **Tự động Ban thất bại!** ${targetTag} — Bot không đủ quyền/role để ban thành viên này (role bot đang thấp hơn hoặc bằng role thành viên, hoặc thiếu quyền **Ban Members**).`);
    }
    return messages;
}

// Mỗi mục historyLog nằm trong config.json và không bao giờ tự mất đi, nên phải chặn số lượng
// để file không phình vô hạn (mỗi lần warn tự động đều ghi lại cả file config.json).
const MAX_MOD_HISTORY_LOG = 50;

async function recordModAction(guild, gConfig, targetId, type, reason = 'Không có lý do', executorTag = 'MimiBot (Tự động)') {
    if (!gConfig.modHistory) gConfig.modHistory = {};
    if (!gConfig.modHistory[targetId]) gConfig.modHistory[targetId] = { warnCount: 0, muteCount: 0, kickCount: 0, banCount: 0 };
    const record = gConfig.modHistory[targetId];
    if (record.warnCount === undefined) record.warnCount = 0; // Tương thích ngược với bản ghi cũ chưa có warnCount

    if (!record.historyLog) record.historyLog = [];
    record.historyLog.push({
        type: type,
        reason: reason,
        moderator: executorTag,
        timestamp: Date.now()
    });
    if (record.historyLog.length > MAX_MOD_HISTORY_LOG) {
        record.historyLog.splice(0, record.historyLog.length - MAX_MOD_HISTORY_LOG);
    }

    if (type === 'warn') {
        record.warnCount++;
        saveConfig();

        if (record.warnCount % 5 === 0) {
            const member = await guild.members.fetch(targetId).catch(() => null);
            if (member) {
                const muteResult = await applyEscalatedMute(
                    guild, gConfig, member,
                    `${client.user.tag} (Tự động)`,
                    `Tự động Mute — đã bị Cảnh Cáo đủ ${record.warnCount} lần`
                );
                if (muteResult?.embed) {
                    const escalateEmbed = new EmbedBuilder()
                        .setColor('#E67E22')
                        .setTitle('⚖️ Tự Động Mute — Leo Thang Kỷ Luật')
                        .setDescription(`Thành viên đã bị **Cảnh Cáo đủ ${record.warnCount} lần**, hệ thống tự động **Mute** theo quy tắc "cứ 5 lần Cảnh Cáo = 1 lần Mute".`)
                        .addFields({ name: '👤 Thành viên', value: `${member.user.tag} (\`${targetId}\`)` })
                        .setTimestamp();
                    await sendModLog(guild, gConfig, { embeds: [escalateEmbed] });
                }
                return { muteResult };
            }
            console.error(`❌ [AutoWarn] Không thể fetch thành viên ${targetId} để mute (có thể đã rời server).`);
        }
        return null;
    }

    if (type === 'mute') {
        record.muteCount++;
        saveConfig();

        if (record.muteCount % 5 === 0) {
            const member = await guild.members.fetch(targetId).catch(() => null);
            if (!member) {
                console.error(`❌ [AutoKick] Không thể fetch thành viên ${targetId} để kick (có thể đã rời server).`);
                return { kickResult: { error: 'member_not_found' } };
            }
            if (!member.kickable) {
                console.error(`❌ [AutoKick] Không thể kick ${member.user.tag} (${targetId}) — member.kickable = false.`);
                return { kickResult: { error: 'not_kickable' } };
            }

            try {
                await member.kick(`Tự động Kick — đã bị Mute đủ ${record.muteCount} lần`);
            } catch (err) {
                console.error(`❌ [AutoKick] Discord API từ chối kick ${member.user.tag} (${targetId}):`, err.message);
                return { kickResult: { error: 'kick_failed', message: err.message } };
            }

            const escalateEmbed = new EmbedBuilder()
                .setColor('#E74C3C')
                .setTitle('⚖️ Tự Động Kick — Leo Thang Kỷ Luật')
                .setDescription(`Thành viên đã bị **Mute đủ ${record.muteCount} lần**, hệ thống tự động **Kick** theo quy tắc "cứ 5 lần Mute = 1 lần Kick".`)
                .addFields({ name: '👤 Thành viên', value: `${member.user.tag} (\`${targetId}\`)` })
                .setTimestamp();
            await sendModLog(guild, gConfig, { embeds: [escalateEmbed] });

            // Tính luôn lần leo thang này là 1 lượt Kick trong lịch sử -> có thể tiếp tục leo thang lên Ban
            const nextResult = await recordModAction(guild, gConfig, targetId, 'kick', `Tự động Kick — đã bị Mute đủ ${record.muteCount} lần`, 'MimiBot (Tự động)');
            return { kickResult: { success: true }, banResult: nextResult?.banResult };
        }
        return null;
    }

    if (type === 'kick') {
        record.kickCount++;
        saveConfig();

        if (record.kickCount % 5 === 0) {
            try {
                await guild.members.ban(targetId, { reason: `Tự động Ban — đã bị Kick đủ ${record.kickCount} lần` });

                const escalateEmbed = new EmbedBuilder()
                    .setColor('#C0392B')
                    .setTitle('⚖️ Tự Động Ban — Leo Thang Kỷ Luật')
                    .setDescription(`Thành viên đã bị **Kick đủ ${record.kickCount} lần**, hệ thống tự động **Ban vĩnh viễn** theo quy tắc "cứ 5 lần Kick = 1 lần Ban".`)
                    .addFields({ name: '👤 Thành viên', value: `<@${targetId}> (\`${targetId}\`)` })
                    .setTimestamp();
                await sendModLog(guild, gConfig, { embeds: [escalateEmbed] });

                const nextResult = await recordModAction(guild, gConfig, targetId, 'ban', `Tự động Ban — đã bị Kick đủ ${record.kickCount} lần`, 'MimiBot (Tự động)');
                return { banResult: { success: true } };
            } catch (err) {
                console.error(`❌ [AutoBan] Không thể tự động Ban ${targetId}:`, err.message);
                return { banResult: { error: 'ban_failed', message: err.message } };
            }
        }
        return null;
    }

    if (type === 'ban') {
        record.banCount++;
        saveConfig();
    }
}

// -----------------------------------------------------------------
// 🔇 THỰC HIỆN MUTE THEO LEO THANG — DÙNG CHUNG CHO /mute (THỦ CÔNG) VÀ
// MUTE TỰ ĐỘNG (VI PHẠM TỪ CẤM...). Cả 2 nguồn đều tính chung 1 bộ đếm
// gConfig.modHistory[id].muteCount, và thời lượng luôn do hệ thống quyết
// định (1 phút → 7 ngày qua 5 lần), không dùng thời lượng tự nhập tay.
// -----------------------------------------------------------------
async function applyEscalatedMute(guild, gConfig, targetMember, executorTag, reason) {
    if (!targetMember || targetMember.user.bot) return null;
    if (!targetMember.moderatable) {
        console.error(`❌ [AutoMute] Không thể mute ${targetMember.user.tag} (${targetMember.id}) — targetMember.moderatable = false. Nguyên nhân thường gặp: (1) Role của BOT đang thấp hơn hoặc ngang role cao nhất của thành viên này trong danh sách Role của server — cần kéo role bot lên CAO HƠN; (2) Bot thiếu quyền "Timeout Members" (Moderate Members); (3) Thành viên này là chủ server (owner) — Discord không cho phép mute owner.`);
        return { error: 'not_moderatable' };
    }

    const previousCount = (gConfig.modHistory && gConfig.modHistory[targetMember.id] && gConfig.modHistory[targetMember.id].muteCount) || 0;
    const { ms, stage, label } = getEscalatedMuteMs(previousCount);

    // Gỡ xác thực trước khi mute (nếu admin đã bật tùy chọn này qua /setup)
    await unverifyBeforeMute(guild, gConfig, targetMember);

    try {
        await targetMember.timeout(ms, reason);
    } catch (err) {
        console.error(`❌ [AutoMute] Discord API từ chối timeout ${targetMember.user.tag} (${targetMember.id}):`, err.message);
        return { error: 'timeout_failed', message: err.message };
    }

    const expireVN = formatTimeVN(Date.now() + ms);
    const embed = new EmbedBuilder()
        .setColor('#F39C12')
        .setTitle('🔇 Thành Viên Đã Bị Mute (Leo Thang)')
        .addFields(
            { name: '👤 Thành viên', value: `${targetMember.user.tag} (\`${targetMember.id}\`)`, inline: true },
            { name: '🛡️ Thực hiện bởi', value: executorTag, inline: true },
            { name: '📶 Lần mute thứ', value: `${previousCount + 1} (mức leo thang ${stage}/5)`, inline: true },
            { name: '⏱️ Thời gian', value: `**${label}**`, inline: true },
            { name: '🕐 Hết hạn lúc', value: expireVN, inline: true },
            { name: '📋 Lý do', value: String(reason).slice(0, 1000) }
        )
        .setTimestamp();

    await sendModLog(guild, gConfig, { embeds: [embed] });
    const nextResult = await recordModAction(guild, gConfig, targetMember.id, 'mute', reason, executorTag);

    return { ms, stage, label, embed, expireVN, muteNumber: previousCount + 1, kickResult: nextResult?.kickResult, banResult: nextResult?.banResult };
}

// -----------------------------------------------------------------
// 🔄 HÀM GỬI LẠI TOÀN BỘ NÚT BẤM (TICKET / CHẤM CÔNG / XÁC THỰC)
// Idempotent: xóa tin nhắn bot cũ trước, gửi lại mới — dùng trong /resetbot
// -----------------------------------------------------------------
async function rebuildGuildPanels(targetGuild, gCfg) {
    const rebuildLog = [];

    // Helper: tạm thời cho bot quyền SendMessages vào kênh nếu chưa có,
    // gửi tin nhắn, sau đó xóa overwrite tạm (kênh trở lại chế độ chỉ xem)
    async function sendToRestrictedChannel(chan, payload) {
        const botId = client.user.id;
        const existingOw = chan.permissionOverwrites.cache.get(botId);
        const canSend = chan.permissionsFor(targetGuild.members.me)?.has(PermissionFlagsBits.SendMessages);

        // Ghi nhớ trạng thái gốc của đúng 3 quyền sắp cấp tạm (true = allow, false = deny, null = không đặt)
        // để lát nữa trả về nguyên trạng — edit() chỉ hiểu dạng object này, không nhận PermissionsBitField.
        const tempPerms = ['SendMessages', 'ViewChannel', 'EmbedLinks'];
        const originalPerms = {};
        for (const perm of tempPerms) {
            originalPerms[perm] = existingOw && existingOw.allow.has(PermissionFlagsBits[perm]) ? true
                : existingOw && existingOw.deny.has(PermissionFlagsBits[perm]) ? false
                    : null;
        }

        if (!canSend) {
            await chan.permissionOverwrites.edit(botId, { SendMessages: true, ViewChannel: true, EmbedLinks: true }).catch(() => null);
        }

        const sent = await chan.send(payload).catch(err => { console.error(`❌ [Rebuild] Không thể gửi vào #${chan.name}:`, err.message); return null; });

        // Khôi phục lại overwrite gốc nếu đã thêm tạm
        if (!canSend) {
            if (existingOw) {
                await chan.permissionOverwrites.edit(botId, originalPerms).catch(() => null);
            } else {
                await chan.permissionOverwrites.delete(botId).catch(() => null);
            }
        }
        return sent;
    }

    // ── TICKET ──
    const ticketChan = gCfg.ticketControlChannelId ? targetGuild.channels.cache.get(gCfg.ticketControlChannelId) : null;
    if (ticketChan) {
        try {
            await clearBotMessages(ticketChan);
            const sent = await sendToRestrictedChannel(ticketChan, buildStandardSetupPanel('ticket'));
            rebuildLog.push(sent ? `  🎫 Gửi lại nút Ticket → <#${ticketChan.id}>` : `  ❌ Gửi nút Ticket thất bại`);
        } catch (err) {
            rebuildLog.push(`  ❌ Lỗi Ticket: ${err.message}`);
        }
    } else {
        rebuildLog.push(`  ⚠️ Kênh Ticket không tìm thấy, bỏ qua`);
    }

    // ── CHẤM CÔNG ──
    const attChan = gCfg.attendanceChannelId ? targetGuild.channels.cache.get(gCfg.attendanceChannelId) : null;
    if (attChan) {
        try {
            await clearBotMessages(attChan);
            const sent = await sendToRestrictedChannel(attChan, buildStandardSetupPanel('attendance'));
            rebuildLog.push(sent ? `  🕒 Gửi lại nút Chấm Công → <#${attChan.id}>` : `  ❌ Gửi nút Chấm Công thất bại`);
        } catch (err) {
            rebuildLog.push(`  ❌ Lỗi Chấm Công: ${err.message}`);
        }
    } else {
        rebuildLog.push(`  ⚠️ Kênh Chấm Công không tìm thấy, bỏ qua`);
    }

    // ── XÁC THỰC ──
    if (gCfg.isVerifySetup) {
        const verifyChan = gCfg.verifyChannelId ? targetGuild.channels.cache.get(gCfg.verifyChannelId) : null;
        if (verifyChan) {
            try {
                await clearBotMessages(verifyChan);
                const verifyEmbed = new EmbedBuilder()
                    .setColor('#5865F2')
                    .setTitle('🛡️ Xác thực · Bắt đầu tham gia cộng đồng')
                    .setDescription(gCfg.verifyMessage || 'Chào mừng bạn! Xác thực để nhận vai trò thành viên và truy cập các kênh dành cho cộng đồng.')
                    .setThumbnail(targetGuild.iconURL({ dynamic: true, size: 256 }) || null)
                    .setFooter({ text: 'Cần trợ giúp? Liên hệ đội ngũ quản trị máy chủ' });
                const verifyRow = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId('verify_btn').setLabel('✅ Xác thực ngay').setStyle(ButtonStyle.Success),
                    new ButtonBuilder().setLabel('🌐 Máy Chủ Hỗ Trợ').setStyle(ButtonStyle.Link).setURL('https://discord.gg/gBUHY3qph2')
                );
                const sent = await sendToRestrictedChannel(verifyChan, isDefaultVerifyMessage(gCfg.verifyMessage)
                    ? buildStandardSetupPanel('verify', { thumbnail: targetGuild.iconURL({ dynamic: true, size: 256 }) || null })
                    : embedToV2Payload(verifyEmbed, { components: [verifyRow], mimiUi: { kind: 'setup', preserveDescription: true } }));
                rebuildLog.push(sent ? `  🛡️ Gửi lại nút Xác Thực → <#${verifyChan.id}>` : `  ❌ Gửi nút Xác Thực thất bại`);
            } catch (err) {
                rebuildLog.push(`  ❌ Lỗi Xác Thực: ${err.message}`);
            }
        } else {
            rebuildLog.push(`  ⚠️ Kênh Xác Thực không tìm thấy (isVerifySetup=true nhưng kênh đã xóa)`);
        }
    }

    // ── GÓP Ý ──
    if (gCfg.isFeedbackSetup) {
        const feedbackChan = gCfg.feedbackChannelId ? targetGuild.channels.cache.get(gCfg.feedbackChannelId) : null;
        if (feedbackChan) {
            try {
                await clearBotMessages(feedbackChan);
                const infoEmbed = new EmbedBuilder()
                    .setColor('#3498DB')
                    .setTitle('📬 Góc góp ý · Cùng xây dựng cộng đồng')
                    .setDescription(
                        'Dùng `/gopy` để gửi ý tưởng cho máy chủ.\n\n' +
                        '**Công khai** hiển thị tên bạn; **ẩn danh** giữ riêng danh tính.\n' +
                        'Ban quản trị sẽ đọc và xem xét các góp ý tại đây.'
                    )
                    .setTimestamp();
                const sent = await sendToRestrictedChannel(feedbackChan, embedToV2Payload(infoEmbed, { mimiUi: { kind: 'feedback' } }));
                rebuildLog.push(sent ? `  📬 Gửi lại bảng Góp Ý → <#${feedbackChan.id}>` : `  ❌ Gửi bảng Góp Ý thất bại`);
            } catch (err) {
                rebuildLog.push(`  ❌ Lỗi Góp Ý: ${err.message}`);
            }
        } else {
            rebuildLog.push(`  ⚠️ Kênh Góp Ý không tìm thấy (isFeedbackSetup=true nhưng kênh đã xóa)`);
        }
    }

    // ── VOICE ROOM (kênh điều khiển) ──
    if (gCfg.isVoiceRoomSetup) {
        const vrControlChan = gCfg.voiceRoomControlChannelId ? targetGuild.channels.cache.get(gCfg.voiceRoomControlChannelId) : null;
        const vrTriggerChan = gCfg.voiceRoomTriggerId ? targetGuild.channels.cache.get(gCfg.voiceRoomTriggerId) : null;
        if (vrControlChan) {
            try {
                await clearBotMessages(vrControlChan);
                const sent = await sendToRestrictedChannel(vrControlChan, buildStandardSetupPanel('voice', { triggerChannelId: vrTriggerChan?.id }));
                rebuildLog.push(sent ? `  🔊 Gửi lại bảng Voice Room → <#${vrControlChan.id}>` : `  ❌ Gửi bảng Voice Room thất bại`);
            } catch (err) {
                rebuildLog.push(`  ❌ Lỗi Voice Room: ${err.message}`);
            }
        } else {
            rebuildLog.push(`  ⚠️ Kênh điều khiển Voice Room không tìm thấy (isVoiceRoomSetup=true nhưng kênh đã xóa)`);
        }
    }

    return rebuildLog;
}

// -----------------------------------------------------------------
// 🛡️ HÀM KHỞI TẠO HỆ THỐNG XÁC THỰC (CHẠY KÈM TRONG /setup, IDEMPOTENT)
// -----------------------------------------------------------------
async function setupVerifySystem(guild, gConfig) {
    // Nếu đã setup xác thực từ trước thì giữ nguyên kênh + tin nhắn + role, không đụng vào nữa
    if (gConfig.isVerifySetup && gConfig.verifyChannelId && guild.channels.cache.get(gConfig.verifyChannelId)) {
        return;
    }

    try {
        let unverifiedRole = gConfig.unverifiedRoleId ? guild.roles.cache.get(gConfig.unverifiedRoleId) : null;
        if (!unverifiedRole) {
            unverifiedRole = guild.roles.cache.find(r => r.name === '🔒 Chưa Xác Thực' || r.name === 'Chưa Xác Thực');
        if (!unverifiedRole) {
            unverifiedRole = await guild.roles.create({ name: '🔒 Chưa Xác Thực', color: '#95A5A6', reason: 'Khởi tạo hệ thống xác thực' });
        }
        }
        gConfig.unverifiedRoleId = unverifiedRole.id;

        let verifiedRole = gConfig.verifiedRoleId ? guild.roles.cache.get(gConfig.verifiedRoleId) : null;
        if (!verifiedRole) {
            verifiedRole = guild.roles.cache.find(r => r.name === '✅ Đã Xác Thực' || r.name === 'Đã Xác Thực');
        if (!verifiedRole) {
            verifiedRole = await guild.roles.create({ name: '✅ Đã Xác Thực', color: '#2ECC71', reason: 'Khởi tạo hệ thống xác thực' });
        }
        }
        gConfig.verifiedRoleId = verifiedRole.id;

        let verifyChannel = gConfig.verifyChannelId ? guild.channels.cache.get(gConfig.verifyChannelId) : null;
        if (!verifyChannel) {
            verifyChannel = guild.channels.cache.find(ch => ch.type === ChannelType.GuildText && ch.name.includes('xác-thực'));
        }
        if (!verifyChannel) {
            verifyChannel = await guild.channels.create({
                name: '✅-xác-thực',
                type: ChannelType.GuildText,
                permissionOverwrites: [
                    { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
                    { id: unverifiedRole.id, allow: [PermissionFlagsBits.ViewChannel], deny: [PermissionFlagsBits.SendMessages] },
                    { id: verifiedRole.id, deny: [PermissionFlagsBits.ViewChannel] },
                    { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] }
                ]
            });
        } else {
            await verifyChannel.permissionOverwrites.edit(unverifiedRole.id, { ViewChannel: true, SendMessages: false }).catch(() => null);
            await verifyChannel.permissionOverwrites.edit(verifiedRole.id, { ViewChannel: false }).catch(() => null);
            await verifyChannel.permissionOverwrites.edit(guild.id, { ViewChannel: false }).catch(() => null);
        }
        gConfig.verifyChannelId = verifyChannel.id;

        // 🔒 Khóa toàn bộ các kênh/danh mục còn lại khỏi tầm nhìn của role chưa xác thực
        const lockPromises = [];
        guild.channels.cache.forEach(ch => {
            if (ch.id === verifyChannel.id) return;
            if (ch.type !== ChannelType.GuildText && ch.type !== ChannelType.GuildVoice && ch.type !== ChannelType.GuildCategory) return;
            lockPromises.push(ch.permissionOverwrites.edit(unverifiedRole.id, { ViewChannel: false }).catch(() => null));
        });
        await Promise.all(lockPromises);

        if (!gConfig.verifyMessage) {
            gConfig.verifyMessage = 'Chào mừng bạn đến với server! Vui lòng nhấn nút bên dưới để xác thực và mở khóa toàn bộ kênh.';
        }

        // Chỉ gửi tin nhắn nút xác thực 1 lần duy nhất (không xóa/gửi lại khi /setup chạy lần sau)
        await clearBotMessages(verifyChannel);
        const verifyEmbed = new EmbedBuilder()
            .setColor('#5865F2')
            .setTitle('🛡️ XÁC THỰC THÀNH VIÊN')
            .setDescription(gConfig.verifyMessage)
            .setThumbnail(guild.iconURL({ dynamic: true, size: 256 }) || null)
            .setFooter({ text: 'Nhấn nút dưới đây để xác thực bạn không phải là Bot' });
        const verifyRow = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('verify_btn').setLabel('✅ Xác Thực Ngay').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setLabel('🌐 Máy Chủ Hỗ Trợ').setStyle(ButtonStyle.Link).setURL('https://discord.gg/gBUHY3qph2')
        );
        await verifyChannel.send(isDefaultVerifyMessage(gConfig.verifyMessage)
            ? buildStandardSetupPanel('verify', { thumbnail: guild.iconURL({ dynamic: true, size: 256 }) || null })
            : embedToV2Payload(verifyEmbed, { components: [verifyRow], mimiUi: { kind: 'setup', preserveDescription: true } }));

        gConfig.isVerifySetup = true;
        saveConfig();
        console.log(`✅ [Verify] Đã khởi tạo hệ thống xác thực cho server: ${guild.id}`);
    } catch (err) {
        console.error(`❌ Lỗi khi khởi tạo hệ thống xác thực cho server ${guild.id}:`, err);
    }
}

// -----------------------------------------------------------------
// 🛡️ GÁN VAI TRÒ XÁC THỰC CHO TOÀN BỘ THÀNH VIÊN HIỆN CÓ CỦA SERVER
// Chạy mỗi khi BẬT /setupverify (cả chế độ Bật thường lẫn 24 Giờ), vì
// setupVerifySystem() chỉ tạo role + khóa kênh, KHÔNG tự gán role cho
// thành viên đã có mặt từ trước (guildMemberAdd chỉ xử lý người MỚI vào).
// Không có role Chưa Xác Thực → thành viên cũ vẫn nhìn thấy mọi kênh
// như bình thường, khiến hệ thống xác thực coi như không có tác dụng.
// -----------------------------------------------------------------
// -----------------------------------------------------------------
// 🔓 HÀM MỞ LẠI CÁC KÊNH KHI TẮT HỆ THỐNG XÁC THỰC
// -----------------------------------------------------------------
async function reopenLockedChannels(guild, gConfig) {
    const unverifiedRole = gConfig.unverifiedRoleId 
        ? guild.roles.cache.get(gConfig.unverifiedRoleId) 
        : guild.roles.cache.find(r => r.name === '🔒 Chưa Xác Thực' || r.name === 'Chưa Xác Thực');

    if (unverifiedRole) {
        const unlockPromises = [];
        guild.channels.cache.forEach(ch => {
            if (ch.permissionOverwrites?.cache?.has(unverifiedRole.id)) {
                unlockPromises.push(ch.permissionOverwrites.delete(unverifiedRole.id).catch(() => null));
            }
        });
        await Promise.all(unlockPromises);
    }
}

async function assignVerifyRolesToAllMembers(guild, gConfig) {
    const stats = { unverifiedAssigned: 0, verifiedBotAssigned: 0, alreadyVerified: 0, failed: 0 };
    if (!gConfig.unverifiedRoleId && !gConfig.verifiedRoleId) return stats;

    try {
        await guild.members.fetch(); // Đảm bảo cache có đầy đủ thành viên (kể cả người chưa tương tác gần đây)
    } catch (err) {
        console.error(`❌ Không thể fetch toàn bộ thành viên server ${guild.id}:`, err.message);
    }

    for (const member of guild.members.cache.values()) {
        if (member.id === client.user.id) continue; // Bỏ qua chính bot

        try {
            if (member.user.bot) {
                // Bot khác trong server → cấp thẳng role Đã Xác Thực, bỏ qua bước xác thực thủ công
                if (gConfig.verifiedRoleId && !member.roles.cache.has(gConfig.verifiedRoleId)) {
                    await member.roles.add(gConfig.verifiedRoleId);
                    stats.verifiedBotAssigned++;
                }
                continue;
            }

            // Thành viên đã có sẵn role Đã Xác Thực thì giữ nguyên, không gán Chưa Xác Thực đè lên
            if (gConfig.verifiedRoleId && member.roles.cache.has(gConfig.verifiedRoleId)) {
                stats.alreadyVerified++;
                continue;
            }

            if (gConfig.unverifiedRoleId && !member.roles.cache.has(gConfig.unverifiedRoleId)) {
                await member.roles.add(gConfig.unverifiedRoleId);
                stats.unverifiedAssigned++;
            }
        } catch (err) {
            stats.failed++;
            console.error(`❌ Không thể gán vai trò xác thực cho ${member.user.tag}:`, err.message);
        }
    }

    return stats;
}

// -----------------------------------------------------------------
// ⏰ HÀM BÁO CÁO TUẦN CHẤM CÔNG GỐC
// -----------------------------------------------------------------
// Khi báo cáo tuần không gửi được, vẫn phải bỏ bớt bản ghi chấm công quá cũ để
// lịch sử không tích lũy vô hạn trong config.json qua nhiều tuần lỗi liên tiếp.
const ATTENDANCE_KEEP_MS = 30 * 24 * 60 * 60 * 1000; // giữ 30 ngày gần nhất

function trimOldAttendance(gConfig) {
    const limit = Date.now() - ATTENDANCE_KEEP_MS;
    for (const userId in gConfig.history) {
        const userObj = gConfig.history[userId];
        if (!userObj || !Array.isArray(userObj.records)) { delete gConfig.history[userId]; continue; }
        userObj.records = userObj.records.filter(r => new Date(r.checkOut).getTime() >= limit);
        if (userObj.records.length === 0) delete gConfig.history[userId];
    }
}

function checkWeeklyReset() {
    setInterval(async () => {
        const now = nowVN(); // Múi giờ Việt Nam
        if (now.getUTCDay() === 1 && now.getUTCHours() === 0 && now.getUTCMinutes() === 0) {
            for (const guildId in config.guilds) {
                const gConfig = config.guilds[guildId];
                if (!gConfig.history || Object.keys(gConfig.history).length === 0) continue;

                const reportChannel = gConfig.weeklyReportChannelId ? await client.channels.fetch(gConfig.weeklyReportChannelId).catch(() => null) : null;
                if (!reportChannel) {
                    // Server chưa/không còn kênh báo cáo tuần thì vẫn phải reset, nếu không lịch sử sẽ phình mãi mãi
                    gConfig.history = {};
                    continue;
                }

                let reportText = `==== TỔNG HỢP GIỜ CÔNG TUẦN QUA ====\n\n`;
                for (const userId in gConfig.history) {
                    const userObj = gConfig.history[userId];
                    let total = 0; (userObj.records || []).forEach(r => total += r.hours);
                    reportText += `👤 ${userObj.username}: ${total.toFixed(2)} GIỜ\n`;
                }

                const filePath = path.join(__dirname, `BaoCao_${guildId}.txt`);
                let reportSent = false;
                try {
                    fs.writeFileSync(filePath, reportText, 'utf-8');
                    reportSent = await reportChannel.send({ content: '📊 Báo cáo chấm công tuần mới:', files: [new AttachmentBuilder(filePath)] })
                        .then(() => true).catch(() => false);
                } catch (e) {
                    console.error(`❌ [Báo cáo tuần] Không thể tạo/gửi báo cáo cho server ${guildId}:`, e.message);
                } finally {
                    try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch { /* không xóa được file tạm thì bỏ qua */ }
                }

                // Chỉ xóa sạch lịch sử khi báo cáo đã gửi được; gửi lỗi thì giữ lại để tuần sau gửi tiếp
                if (reportSent) gConfig.history = {};
                else trimOldAttendance(gConfig);
            }
            saveConfig();
        }
    }, 60000);
}

// -----------------------------------------------------------------
// 🔄 JOB RESET XÁC THỰC 24 GIỜ (00:00 MÚI GIỜ VIỆT NAM UTC+7)
// Kiểm tra mỗi 30 giây, kích hoạt đúng khi giờ VN = 00:00
// -----------------------------------------------------------------
function startDailyVerifyReset() {
    let lastResetDate = null;

    setInterval(async () => {
        // Lấy giờ hiện tại theo múi giờ Việt Nam (UTC+7)
        const nowVN = new Date(Date.now() + 7 * 60 * 60 * 1000);
        const hhVN = nowVN.getUTCHours();
        const mmVN = nowVN.getUTCMinutes();
        const dateKeyVN = `${nowVN.getUTCFullYear()}-${nowVN.getUTCMonth()}-${nowVN.getUTCDate()}`;

        // Kích hoạt đúng 00:00 VN và chỉ 1 lần mỗi ngày
        if (hhVN !== 0 || mmVN !== 0) return;
        if (lastResetDate === dateKeyVN) return;
        lastResetDate = dateKeyVN;

        console.log(`🔄 [Verify 24h] Bắt đầu reset xác thực 00:00 VN — ${new Date().toISOString()}`);
        const dayOfWeekVN = nowVN.getUTCDay(); // 0=CN, 1=Thứ 2, ... 6=Thứ 7

        for (const guildId in config.guilds) {
            const gConfig = config.guilds[guildId];
            if (!gConfig.isVerifySetup || !gConfig.verifyDailyMode) continue;

            const guild = client.guilds.cache.get(guildId);
            if (!guild) continue;

            const verifiedRole = gConfig.verifiedRoleId ? guild.roles.cache.get(gConfig.verifiedRoleId) : null;
            const unverifiedRole = gConfig.unverifiedRoleId ? guild.roles.cache.get(gConfig.unverifiedRoleId) : null;
            if (!verifiedRole || !unverifiedRole) continue;

            const verifiedTodayIds = new Set(Object.keys(gConfig.verifyDailyMembers || {}));

            // ── Reset về Chưa Xác Thực cho những ai đã xác thực hôm qua ──
            let resetCount = 0;
            for (const memberId of verifiedTodayIds) {
                const member = await guild.members.fetch(memberId).catch(() => null);
                if (!member) { delete gConfig.verifyDailyMembers[memberId]; continue; }

                await member.roles.remove(verifiedRole).catch(() => null);
                await member.roles.add(unverifiedRole).catch(() => null);
                delete gConfig.verifyDailyMembers[memberId];
                resetCount++;
            }

            // ── Đầu tuần (Thứ 2, 00:00 VN) -> reset bộ đếm bỏ lỡ của tuần mới ──
            if (dayOfWeekVN === 1) {
                gConfig.verifyMissCount = {};
                gConfig.verifyReminded = {};
            }
            if (!gConfig.verifyMissCount) gConfig.verifyMissCount = {};
            if (!gConfig.verifyReminded) gConfig.verifyReminded = {};

            // ── Đếm số ngày bỏ lỡ xác thực trong tuần, nhắc nhở nếu bỏ lỡ QUÁ 5 ngày/tuần ──
            const subjectMembers = new Set([
                ...unverifiedRole.members.keys(),
                ...verifiedRole.members.keys()
            ]);
            for (const memberId of subjectMembers) {
                if (verifiedTodayIds.has(memberId)) continue; // Hôm nay đã xác thực -> không tính là bỏ lỡ

                gConfig.verifyMissCount[memberId] = (gConfig.verifyMissCount[memberId] || 0) + 1;

                // Nhắc nhở tổng cộng 6 lần (1 lần gốc + 5 lần thêm), mỗi lần bỏ lỡ thêm 1 ngày
                // sau khi đã vượt mốc 5 ngày sẽ nhắc thêm 1 lần, cho đến khi đủ 6 lần thì dừng.
                const remindedCount = gConfig.verifyReminded[memberId] || 0;
                const MAX_REMINDS = 6;
                if (gConfig.verifyMissCount[memberId] > 5 && remindedCount < MAX_REMINDS) {
                    gConfig.verifyReminded[memberId] = remindedCount + 1;
                    const member = guild.members.cache.get(memberId) || await guild.members.fetch(memberId).catch(() => null);
                    if (member) {
                        const verifyChan = gConfig.verifyChannelId ? guild.channels.cache.get(gConfig.verifyChannelId) : null;
                        const lanThu = remindedCount + 1;
                        member.send({
                            content: `🔔 Chào **${member.displayName}**, bạn đã **bỏ lỡ xác thực hằng ngày hơn 5 ngày** trong tuần này tại **${guild.name}**. (Nhắc nhở lần ${lanThu}/${MAX_REMINDS})` +
                                (verifyChan ? `\n👉 Vào ${verifyChan} để xác thực lại${lanThu >= MAX_REMINDS ? '' : ' và không bị nhắc nữa nhé'}!` : '')
                        }).catch(() => null);
                    }
                }
            }

            saveConfig();
            console.log(`✅ [Verify 24h] Server ${guildId}: Đã reset ${resetCount} thành viên về Chưa Xác Thực.`);
        }
    }, 30000); // Kiểm tra mỗi 30 giây để đảm bảo không bỏ lỡ mốc 00:00
}

// -----------------------------------------------------------------
// 🗓️ JOB RESET BỘ ĐẾM KỶ LUẬT HÀNG THÁNG (00:00 NGÀY 1 — MÚI GIỜ VIỆT NAM UTC+7)
// Mỗi đầu tháng, đưa Cảnh cáo / Mute / Kick / Ban của mọi thành viên về 0 để
// bắt đầu chu kỳ leo thang mới. Lịch sử chi tiết (historyLog) vẫn được giữ lại.
// Dùng cùng cơ chế "kiểm tra mỗi 30 giây theo giờ VN" như job reset xác thực 24h.
// -----------------------------------------------------------------
function startMonthlyModReset() {
    let lastResetMonth = null;

    setInterval(() => {
        const nowVN = new Date(Date.now() + VN_OFFSET * 3_600_000);
        const hhVN = nowVN.getUTCHours();
        const mmVN = nowVN.getUTCMinutes();
        const dayVN = nowVN.getUTCDate();
        const monthKeyVN = `${nowVN.getUTCFullYear()}-${nowVN.getUTCMonth()}`;

        // Chỉ kích hoạt đúng 00:00 VN ngày 1 hàng tháng, và chỉ 1 lần mỗi tháng
        if (dayVN !== 1 || hhVN !== 0 || mmVN !== 0) return;
        if (lastResetMonth === monthKeyVN) return;
        lastResetMonth = monthKeyVN;

        console.log(`🗓️ [ModReset] Bắt đầu reset bộ đếm kỷ luật đầu tháng — ${new Date().toISOString()}`);

        let totalGuilds = 0;
        let totalMembers = 0;
        for (const guildId in config.guilds) {
            const gConfig = config.guilds[guildId];
            if (!gConfig.modHistory) continue;

            let resetCount = 0;
            for (const memberId in gConfig.modHistory) {
                const record = gConfig.modHistory[memberId];
                if (!record) continue;
                if ((record.warnCount || 0) === 0 && (record.muteCount || 0) === 0 &&
                    (record.kickCount || 0) === 0 && (record.banCount || 0) === 0) continue;

                record.warnCount = 0;
                record.muteCount = 0;
                record.kickCount = 0;
                record.banCount = 0;
                resetCount++;
            }

            if (resetCount > 0) {
                totalGuilds++;
                totalMembers += resetCount;

                // Ghi nhật ký quản trị (nếu server có bật kênh nhật ký)
                const guild = client.guilds.cache.get(guildId);
                if (guild) {
                    const resetEmbed = new EmbedBuilder()
                        .setColor('#3498DB')
                        .setTitle('🗓️ Reset Bộ Đếm Kỷ Luật Hàng Tháng')
                        .setDescription(
                            `Đầu tháng mới — hệ thống đã đưa bộ đếm **Cảnh cáo / Mute / Kick / Ban** của ` +
                            `**${resetCount}** thành viên về **0**.\n` +
                            `Lịch sử chi tiết vẫn được giữ nguyên; chỉ số đếm leo thang được làm mới.`
                        )
                        .setTimestamp();
                    sendModLog(guild, gConfig, { embeds: [resetEmbed] });
                }
            }
        }

        saveConfig();
        console.log(`✅ [ModReset] Đã reset bộ đếm kỷ luật cho ${totalMembers} thành viên trên ${totalGuilds} server.`);

        // 🗓️ Tự động reset lịch sử số lần ban minigame về 0 vào ngày 1 hàng tháng
        let totalEcoReset = 0;
        if (typeof economyData !== 'undefined' && economyData) {
            const ecoMonthKey = `${nowVN.getUTCFullYear()}-${String(nowVN.getUTCMonth() + 1).padStart(2, '0')}`;
            for (const uid in economyData) {
                const u = economyData[uid];
                if (u && u.banHistory) {
                    u.banHistory.count = 0;
                    u.banHistory.monthKey = ecoMonthKey;
                    totalEcoReset++;
                }
            }
            if (totalEcoReset > 0) {
                saveEconomy();
                console.log(`🗓️ [Economy Reset] Đã reset lịch sử ban minigame về 0 cho ${totalEcoReset} tài khoản vào ngày 1.`);
            }
        }
    }, 30000); // Kiểm tra mỗi 30 giây để không bỏ lỡ mốc 00:00 ngày 1
}

// -----------------------------------------------------------------
// 🧹 DỌN CÁC GIVEAWAY ĐÃ KẾT THÚC TỪ LÂU KHỎI config.json
// Mỗi giveaway lưu kèm cả danh sách participants và chỉ được đánh dấu ended = true,
// không bao giờ bị xóa — để lâu sẽ làm config.json phình to và mọi lần saveConfig() chậm dần.
// -----------------------------------------------------------------
const GIVEAWAY_KEEP_MS = 7 * 24 * 60 * 60 * 1000; // giữ 7 ngày sau khi kết thúc để còn tra lại kết quả

function startYearlyModReset() {
    let lastResetYear = null;
    setInterval(() => {
        const nowVN = new Date(Date.now() + VN_OFFSET * 3_600_000);
        const mmVN = nowVN.getUTCMonth();
        const dayVN = nowVN.getUTCDate();
        const yearKey = nowVN.getUTCFullYear().toString();

        if (mmVN !== 0 || dayVN !== 1 || nowVN.getUTCHours() !== 0 || nowVN.getUTCMinutes() !== 0) return;
        if (lastResetYear === yearKey) return;
        lastResetYear = yearKey;

        for (const guildId in config.guilds) {
            const gConfig = config.guilds[guildId];
            if (gConfig.modHistory) {
                gConfig.modHistory = {}; // Xóa sạch lịch sử hàng năm
            }
        }
        saveConfig();
        console.log(`✅ [YearlyModReset] Đã reset toàn bộ lịch sử kỷ luật cho năm ${yearKey}`);
    }, 30000);
}

function startAutoCheckOut() {
    setInterval(() => {
        const nowMs = Date.now();
        let changed = false;
        for (const guildId in config.guilds) {
            const gConfig = config.guilds[guildId];
            if (!gConfig.attendance) continue;
            
            for (const userId in gConfig.attendance) {
                const checkInTime = new Date(gConfig.attendance[userId]).getTime();
                if (nowMs - checkInTime > 4 * 60 * 60 * 1000) {
                    // Auto check-out after 4 hours
                    delete gConfig.attendance[userId];
                    if (!gConfig.history) gConfig.history = {};
                    if (!gConfig.history[userId]) gConfig.history[userId] = { username: "User " + userId, records: [] };
                    
                    const outTime = new Date(checkInTime + 4 * 60 * 60 * 1000);
                    gConfig.history[userId].records.push({ 
                        checkIn: new Date(checkInTime).toISOString(), 
                        checkOut: outTime.toISOString(), 
                        hours: 4 
                    });
                    changed = true;
                    
                    // Log to channel if exists
                    try {
                        if (gConfig.logChannelId) {
                            const guild = client.guilds.cache.get(guildId);
                            if (guild) {
                                const logChannel = guild.channels.cache.get(gConfig.logChannelId);
                                if (logChannel) {
                                    const member = guild.members.cache.get(userId);
                                    const dateString = new Date(checkInTime).toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
                                    const inString = formatTimeVN(new Date(checkInTime)).split(' ')[0];
                                    const outString = formatTimeVN(new Date(outTime)).split(' ')[0];
                                    
                                    const container = new ContainerBuilder()
                                        .setAccentColor(0xE74C3C)
                                        .addTextDisplayComponents(new TextDisplayBuilder().setContent('## ⚠️ THÔNG BÁO RA CA TỰ ĐỘNG'))
                                        .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Medium).setDivider(true))
                                        .addSectionComponents(
                                            new SectionBuilder()
                                                .addTextDisplayComponents(
                                                    new TextDisplayBuilder().setContent(
                                                        `> Nhân sự <@${userId}> đã bị hệ thống tự động chốt ca.\n*Lý do: Làm việc quá 4 tiếng không nghỉ.*\n\n` +
                                                        `**📅 Ngày Làm Việc:** \`${dateString}\`\n` +
                                                        `**⏰ Giờ Vào Ca:** \`${inString}\`\n` +
                                                        `**⏰ Giờ Rời Ca:** \`${outString}\`\n` +
                                                        `**⏱️ Tổng Thời Gian Làm:** \`4 giờ 0 phút 0 giây\``
                                                    )
                                                )
                                                .setThumbnailAccessory(new ThumbnailBuilder().setURL(member ? member.user.displayAvatarURL({ dynamic: true }) : client.user.displayAvatarURL()))
                                        );
                                    logChannel.send({ components: [container], flags: MessageFlags.IsComponentsV2 }).catch(() => null);
                                }
                            }
                        }
                    } catch(e) {}
                }
            }
        }
        if (changed) saveConfig();
    }, 60000);
}

function pruneEndedGiveaways() {
    let removed = 0;
    for (const guildId in config.guilds) {
        const gConfig = config.guilds[guildId];
        if (!gConfig.giveaways) continue;
        for (const [msgId, g] of Object.entries(gConfig.giveaways)) {
            if (!g || !g.ended) continue;
            if (Date.now() - (g.endTime || 0) < GIVEAWAY_KEEP_MS) continue;
            if (giveawayTimers.has(msgId)) continue; // vẫn còn timer đếm ngược thì để nguyên cho an toàn
            delete gConfig.giveaways[msgId];
            removed++;
        }
    }
    if (removed > 0) {
        saveConfig();
        console.log(`🧹 [Giveaway] Đã dọn ${removed} giveaway kết thúc quá ${GIVEAWAY_KEEP_MS / 86_400_000} ngày khỏi config.json.`);
    }
    return removed;
}

pruneEndedGiveaways();
setInterval(pruneEndedGiveaways, 24 * 60 * 60 * 1000).unref(); // dọn lại mỗi ngày vì bot chạy liên tục nhiều tuần

// -----------------------------------------------------------------
// 🎵 HỆ THỐNG NGHE NHẠC YOUTUBE (TÌM KIẾM + ĐIỀU KHIỂN BẰNG NÚT BẤM)
// Yêu cầu cài thêm: npm install @discordjs/voice yt-dlp-exec libsodium-wrappers
// Yêu cầu cài thêm trên máy chủ (không phải qua npm): yt-dlp
//   - Windows/macOS/Linux: xem hướng dẫn cài tại https://github.com/yt-dlp/yt-dlp#installation
//   - yt-dlp cần được cập nhật thường xuyên (yt-dlp -U) vì YouTube liên tục thay đổi cơ chế chống bot.
// GHI CHÚ: đã bỏ @distube/ytdl-core + yt-search vì @distube/ytdl-core đã ngừng bảo trì (archived 16/08/2025)
// và bị YouTube chặn hoàn toàn (lỗi "Sign in to confirm you're not a bot" / HTTP 410) — đây là lý do
// bot cũ "tìm được nhạc nhưng không phát được". yt-dlp-exec gọi trực tiếp binary yt-dlp (được cộng đồng
// vá lỗi rất nhanh mỗi khi YouTube đổi thuật toán) nên ổn định hơn nhiều cho cả việc tìm kiếm lẫn phát nhạc.
// -----------------------------------------------------------------
let voiceLib = null;
try { voiceLib = require('@discordjs/voice'); } catch {
    console.warn('⚠️ [Music] Chưa cài @discordjs/voice — tính năng nghe nhạc sẽ không hoạt động.');
}
let ytDlpExec = null;
try { ytDlpExec = require('yt-dlp-exec'); } catch {
    console.warn('⚠️ [Music] Chưa cài yt-dlp-exec — tính năng nghe nhạc sẽ không hoạt động.');
}
// Proxy riêng cho YouTube + bản sao cookies chỉ đọc cho từng tiến trình yt-dlp.
// Không log URL proxy vì có thể chứa user/password.
// Relay Tailscale (máy nhà làm exit node) được ưu tiên hơn MIMI_YOUTUBE_PROXY.
const tailscaleConfig = readTailscaleConfig();
if (tailscaleConfig.state === 'invalid') console.warn('[Tailscale] MIMI_TAILSCALE_EXIT_NODE không hợp lệ (dùng tên máy hoặc IP 100.x); bỏ qua relay.');
const tailscaleRelay = tailscaleConfig.enabled
    ? createTailscaleRelay(tailscaleConfig, { rootDir: path.join(__dirname, 'data', 'tailscale'), log: console.log }) : null;
const youtubeProxy = tailscaleRelay
    ? { url: tailscaleRelay.proxyUrl, status: { enabled: true, state: 'ready', scheme: 'http', ffmpegCompatible: true, via: 'tailscale' } }
    : readYoutubeProxy();
if (tailscaleRelay) console.log('[YouTube] Dùng relay Tailscale (máy nhà) cho request YouTube.');
else if (youtubeProxy.status.state === 'ready') console.log(`[YouTube] Dùng proxy ${youtubeProxy.status.scheme} cho request YouTube.`);
else if (youtubeProxy.status.state === 'invalid') console.warn('[YouTube] MIMI_YOUTUBE_PROXY không hợp lệ (dùng http://user:pass@host:port hoặc dòng user:pass:host:port của nhà cung cấp); bỏ qua proxy.');
// Đi qua proxy chậm hơn IP hosting: nới thời gian chờ byte đầu/metadata/socket cho YouTube.
const youtubeTimeouts = readYoutubeTimeouts(process.env, Boolean(youtubeProxy.url));
// Proxy sticky session (`-ssid-xxxx` trong user): YouTube chặn IP nào thì tạo phiên/IP mới.
const youtubeProxyRotator = createProxySessionRotator(youtubeProxy.url);
if (youtubeProxyRotator.status().rotatable) console.log('[YouTube] Proxy có phiên sticky: tự đổi IP khi YouTube chặn (tối đa 6 lần/30 phút).');
// Kiểm tra 2 kết nối nhẹ lúc khởi động: trang YouTube và CDN audio googlevideo.
// PROXY_407 = sai user/mật khẩu; PROXY_403/CLOSED ở googlevideo = nhà cung cấp chặn domain video.
function logYoutubeProxyCheck() {
    return checkYoutubeProxy(youtubeProxyRotator.current()).then(results => {
        if (!results) return console.log('[YouTube] Bỏ qua kiểm tra proxy (chỉ kiểm tra proxy http://).');
        for (const result of results) {
            console.log(`[YouTube] Kiểm tra proxy -> ${result.host}: ${result.ok ? `OK (HTTP ${result.status})` : `LỖI ${result.code}`} sau ${result.ms}ms`);
        }
    }).catch(() => console.warn('[YouTube] Không kiểm tra được proxy.'));
}
if (tailscaleRelay) {
    // Relay chưa chạy/máy nhà tắt: request YouTube lỗi kết nối (không lộ IP hosting) và
    // bài nguồn Tự động chuyển SoundCloud. Kiểm tra lại mỗi phút để báo khi máy nhà bật/tắt.
    let lastRelayState = null;
    const reportRelay = status => {
        const label = status.state === 'running' ? 'running' : `${status.state}:${status.code || ''}`;
        if (label === lastRelayState) return;
        lastRelayState = label;
        if (status.state === 'running') {
            console.log('[Tailscale] Relay sẵn sàng: YouTube đi qua exit node (máy nhà).');
            logYoutubeProxyCheck();
        } else console.warn(`[Tailscale] Relay chưa sẵn sàng: ${status.code || status.state}.`);
    };
    tailscaleRelay.start().then(reportRelay);
    setInterval(() => tailscaleRelay.refresh().then(reportRelay).catch(() => null), 60000).unref();
    process.once('exit', () => tailscaleRelay.stop());
} else if (youtubeProxy.url) logYoutubeProxyCheck();
if (ytDlpExec) ytDlpExec = wrapYtDlp(ytDlpExec, { getProxy: () => youtubeProxyRotator.current(),
    runtimeDir: path.join(__dirname, 'data', 'youtube-cookie-runtime') });

const youtubeCooldownPath = path.join(__dirname, 'data', 'youtube-cooldown.json');
let savedYoutubeCooldown;
try { savedYoutubeCooldown = JSON.parse(fs.readFileSync(youtubeCooldownPath, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') console.warn('[YouTube] Không đọc được thời gian chờ đã lưu.'); }
// Cooldown lưu theo IP/proxy đang dùng. Đổi proxy hoặc phiên ssid thì không kế thừa lệnh chặn của IP cũ.
if (savedYoutubeCooldown && (savedYoutubeCooldown.network || 'direct') !== youtubeProxyRotator.networkKey()) {
    console.log('[YouTube] Bỏ thời gian chờ đã lưu vì đã đổi proxy/IP.');
    savedYoutubeCooldown = undefined;
}
const youtubeRequests = createYoutubeRequestPolicy({
    ...readYoutubeRequestLimits(),
    saved: savedYoutubeCooldown,
    onCooldown({ reason, until }) {
        console.warn(`[YouTube] source=${reason} retryAt=${new Date(until).toISOString()}`);
        try {
            fs.mkdirSync(path.dirname(youtubeCooldownPath), { recursive: true });
            fs.writeFileSync(youtubeCooldownPath + '.tmp', JSON.stringify({ reason, until, network: youtubeProxyRotator.networkKey() }), { mode: 0o600 });
            fs.renameSync(youtubeCooldownPath + '.tmp', youtubeCooldownPath);
        } catch { console.warn('[YouTube] Không lưu được thời gian chờ xuống đĩa.'); }
        // IP proxy bị chặn: đổi sang phiên mới thay vì bắt mọi server chờ hết cooldown.
        // Lỗi trùng từ các tiến trình mở cùng lúc (trong 20 giây) dùng chung lần đổi đó.
        const recentlyRotated = youtubeProxyRotator.rotatedWithin(20000);
        if (recentlyRotated || youtubeProxyRotator.rotate()) {
            if (!recentlyRotated) {
                const session = youtubeProxyRotator.status();
                console.warn(`[YouTube] IP proxy bị ${reason} -> đổi sang phiên IP mới (${session.recentRotations}/${session.maxRotations} trong 30 phút).`);
            }
            youtubeRequests.clear();
            try { fs.rmSync(youtubeCooldownPath, { force: true }); } catch { /* Đã xoá. */ }
            return;
        }
        if (reason === 'YOUTUBE_BOT_CHECK' && youtubePoProvider.snapshot().ready) youtubeCookieVerifier.start();
    }
});

async function extractMusicMetadata(url, flags, options) {
    if (!isYoutubeRequest(url)) return ytDlpExec(url, flags, options);
    await youtubeRequests.acquire({ signal: options?.signal });
    const nativeGuest = isVerifiedNativeYoutubeGuest(youtubeLinkVerification);
    const verifiedCookie = nativeGuest ? null : getVerifiedYoutubeCookie();
    const requestFlags = { ...flags, ignoreErrors: false, retries: 0, extractorRetries: 0 };
    if (nativeGuest || verifiedCookie) {
        delete requestFlags.extractorArgs;
        delete requestFlags.cookies;
        delete requestFlags.cookiesFromBrowser;
        Object.assign(requestFlags, youtubePoProvider.options(undefined, { nativeClient: true }));
        if (verifiedCookie) requestFlags.cookies = verifiedCookie.path;
    }
    try {
        return await ytDlpExec(url, requestFlags, options);
    } catch (error) {
        const safe = classifyMusicSourceError(error);
        invalidateYoutubeCookieOnError(verifiedCookie, safe.code);
        if (!youtubeRequests.observe(error)) throw error;
        throw Object.assign(new Error(safe.message), { code: safe.code });
    }
}

// -----------------------------------------------------------------
// 🔊 THƯ VIỆN ĐỌC TIN NHẮN (TTS) — Google TTS + ffmpeg-static
// google-tts-api tạo URL/base64 MP3 (giới hạn ~200 ký tự/lần).
// Phát MP3 qua @discordjs/voice CẦN ffmpeg — trỏ FFMPEG_PATH vào ffmpeg-static
// để voice tự tìm thấy mà không cần cài ffmpeg riêng trên host.
// -----------------------------------------------------------------
let googleTTS = null;
try {
    googleTTS = require('./googleTts');
} catch {
    console.warn('⚠️ [TTS] Chưa cài google-tts-api — tính năng đọc tin nhắn sẽ không hoạt động.');
}
try {
    const ffmpegPath = require('ffmpeg-static');
    if (ffmpegPath) {
        process.env.FFMPEG_PATH = ffmpegPath;
        
        // KIỂM TRA & TỰ TẢI FFMPEG NẾU LỖI HOST KHÔNG CÀI ĐƯỢC
        if (!fs.existsSync(ffmpegPath)) {
            console.log('⚠️ [Music] Không tìm thấy ffmpeg tại ' + ffmpegPath + ' (do host chặn npm install script). Đang tự động tải về...');
            // Tên file release đúng có tiền tố 'ffmpeg-' (VD: ffmpeg-linux-x64 chứ không phải linux-x64)
            const FFMPEG_VER = 'b6.1.1';
            const ffmpegUrlBase = `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_VER}/ffmpeg-`;
            let ffmpegUrl = ffmpegUrlBase + 'linux-x64';
            if (process.platform === 'win32') ffmpegUrl = ffmpegUrlBase + 'win32-x64';
            else if (process.arch === 'arm64') ffmpegUrl = ffmpegUrlBase + (process.platform === 'darwin' ? 'darwin-arm64' : 'linux-arm64');
            else if (process.platform === 'darwin') ffmpegUrl = ffmpegUrlBase + 'darwin-x64';
            
            // Tải đồng bộ/ngầm ngay lặp tức
            downloadFileFollowRedirect(ffmpegUrl, ffmpegPath + '.download').then(() => {
                fs.renameSync(ffmpegPath + '.download', ffmpegPath);
                if (process.platform !== 'win32') fs.chmodSync(ffmpegPath, 0o755);
                console.log('✅ [Music] Đã tự động tải xong ffmpeg - tính năng phát nhạc đã sẵn sàng!');
            }).catch(err => {
                console.error('❌ [Music] Lỗi tự động tải ffmpeg:', err.message);
            });
        } else {
            // Cấp quyền thực thi nếu đã có
            if (process.platform !== 'win32') {
                try {
                    fs.chmodSync(ffmpegPath, 0o755);
                } catch (e) {
                    console.warn('⚠️ [Music] Không thể cấp quyền thực thi cho ffmpeg tại ' + ffmpegPath + ':', e.message);
                }
            }
        }
    }
} catch {
    console.warn('⚠️ [TTS] Chưa cài ffmpeg-static — tính năng đọc tin nhắn có thể không phát được âm thanh.');
}

// -----------------------------------------------------------------
// 🔧 TỰ ĐỘNG TẢI BINARY yt-dlp NẾU BỊ THIẾU
// Nguyên nhân lỗi "spawn .../yt-dlp-exec/bin/yt-dlp ENOENT": gói yt-dlp-exec cài qua npm
// THÀNH CÔNG nhưng script postinstall (tải file thực thi yt-dlp) đã KHÔNG chạy được —
// rất hay gặp trên các host chạy panel dạng Pterodactyl vì họ tắt postinstall khi npm install.
// Đoạn dưới đây tự tải file yt-dlp trực tiếp từ GitHub Releases và đặt đúng chỗ mà
// yt-dlp-exec đang tìm, không cần quyền truy cập shell/console của host.
// -----------------------------------------------------------------
const YTDLP_BIN_DIR = path.join(__dirname, 'node_modules', 'yt-dlp-exec', 'bin');
const YTDLP_BIN_NAME = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
const YTDLP_BIN_PATH = path.join(YTDLP_BIN_DIR, YTDLP_BIN_NAME);

function getYtDlpDownloadUrl() {
    const base = 'https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/latest/download/';
    if (process.platform === 'win32') return base + 'yt-dlp.exe';
    if (process.platform === 'darwin') return base + 'yt-dlp_macos';
    return base + 'yt-dlp'; // Linux — đúng với hầu hết các host chạy bot 24/7
}

function downloadFileFollowRedirect(url, destPath, redirectsLeft = 5) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, { headers: { 'User-Agent': 'MI-BOT' } }, (res) => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
                res.resume();
                if (redirectsLeft <= 0) return reject(new Error('Quá nhiều lần chuyển hướng khi tải yt-dlp.'));
                return downloadFileFollowRedirect(res.headers.location, destPath, redirectsLeft - 1).then(resolve, reject);
            }
            if (res.statusCode !== 200) {
                res.resume();
                return reject(new Error(`Tải yt-dlp thất bại — máy chủ trả về HTTP ${res.statusCode}.`));
            }
            // Dùng pipeline để lỗi/đứt kết nối giữa chừng luôn được lan truyền: nếu chỉ res.pipe()
            // thì khi mất mạng giữa body, 'finish' không bao giờ bắn và Promise treo vĩnh viễn,
            // kéo theo ytDlpEnsurePromise kẹt mãi khiến bot không bao giờ thử tải lại yt-dlp nữa.
            streamPipeline(res, fs.createWriteStream(destPath), (err) => {
                if (!err) return resolve();
                req.destroy();
                fs.unlink(destPath, () => reject(err));
            });
        });
        req.on('error', reject);
        req.setTimeout(120000, () => req.destroy(new Error('Quá thời gian chờ khi tải yt-dlp (120 giây).')));
    });
}

// Nightly có thể phát hành bản sửa YouTube mỗi ngày. Thời gian cập nhật
// binary độc lập với thời gian chờ gửi yêu cầu tới YouTube.
const YTDLP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
function isYtDlpFresh() {
    try {
        return (Date.now() - fs.statSync(YTDLP_BIN_PATH).mtimeMs) < YTDLP_MAX_AGE_MS;
    } catch {
        return false; // không đọc được (file không tồn tại) -> coi như cần tải
    }
}

// Dùng chung 1 Promise để nhiều lệnh /play gọi cùng lúc không tải trùng nhiều bản
let ytDlpEnsurePromise = null;
async function ensureYtDlpBinary() {
    if (!ytDlpExec) return false; // Chưa cài gói yt-dlp-exec qua npm thì chịu, không tự cài được
    if (fs.existsSync(YTDLP_BIN_PATH) && isYtDlpFresh()) return true; // đã có & còn mới -> khỏi tải lại
    if (ytDlpEnsurePromise) return ytDlpEnsurePromise;

    const alreadyExists = fs.existsSync(YTDLP_BIN_PATH);
    ytDlpEnsurePromise = (async () => {
        try {
            console.log(alreadyExists
                ? '🔄 [Music] Binary yt-dlp đã cũ — đang tự động cập nhật bản mới nhất để tránh lỗi 403...'
                : '⚠️ [Music] Không tìm thấy binary yt-dlp tại ' + YTDLP_BIN_PATH + ' — đang tự động tải về...');
            fs.mkdirSync(YTDLP_BIN_DIR, { recursive: true });
            const tmpPath = YTDLP_BIN_PATH + '.download';
            await downloadFileFollowRedirect(getYtDlpDownloadUrl(), tmpPath);
            if (process.platform !== 'win32') fs.chmodSync(tmpPath, 0o755);
            // Giữ binary đang dùng nếu tải hoặc thay thế thất bại.
            fs.renameSync(tmpPath, YTDLP_BIN_PATH);
            console.log('✅ [Music] Đã ' + (alreadyExists ? 'cập nhật' : 'tải') + ' xong binary yt-dlp — tính năng nghe nhạc đã sẵn sàng!');
            return true;
        } catch (err) {
            console.error('❌ [Music] Không thể tự động tải/cập nhật yt-dlp:', err.message);
            console.error('   → Nếu host chặn kết nối ra ngoài lúc chạy, hãy tự tải file tại https://github.com/yt-dlp/yt-dlp/releases/latest và đặt vào: ' + YTDLP_BIN_PATH);
            return fs.existsSync(YTDLP_BIN_PATH);
        } finally {
            ytDlpEnsurePromise = null;
        }
    })();

    return ytDlpEnsurePromise;
}

// Provider độc lập không giữ Discord chờ cài đặt; chỉ nhận kết nối loopback.
const youtubePoEnabled = process.env.MIMI_YOUTUBE_PO_ENABLED === '1'
    || (process.platform === 'linux' && process.env.MIMI_YOUTUBE_PO_ENABLED !== '0');
// Không tự tải bằng session tài khoản ở mỗi lần khởi động. Cookie chỉ được
// dùng khi một lượt phát guest báo cần đăng nhập, hoặc khi chủ bot bật probe
// chẩn đoán rõ ràng bằng MIMI_YOUTUBE_COOKIE_CHECK=1.
const youtubeCookieCheckEnabled = process.env.MIMI_YOUTUBE_COOKIE_CHECK === '1';
const youtubePoCheckEnabled = process.env.MIMI_YOUTUBE_PO_CHECK === '1';
const youtubePoProvider = createYoutubePoProvider({
    install: ({ signal }) => installYoutubePo({ rootDir: __dirname, signal, log: console.log }),
    root: __dirname, log: console.log
});
let youtubePoVerification = null;
let youtubeLinkVerification = null;
const youtubeDiagnosticController = new AbortController();
const youtubeCookieVerifier = createYoutubeCookieVerification({
    readCookieSource: () => youtubeCookieSource.read(),
    isProviderReady: () => youtubePoProvider.snapshot().ready,
    canProbe: () => !youtubeRequests.status(),
    // Receipt cũ chỉ kiểm tra container. Phiên dùng cho phát thật cần packet Opus.
    receiptDir: path.join(__dirname, 'data', 'youtube-po', 'cookie-default-opus-checks'),
    probe: async ({ signal }) => {
        const source = youtubeCookieSource.read();
        if (!source.path || source.status.state !== 'ready' || !source.status.hasAuthCookies) {
            throw new Error('COOKIE_SOURCE_CHANGED');
        }
        const options = { ...getYtCommonOpts(undefined, { nativeClient: true }), cookies: source.path };
        const getOptions = () => {
            const current = youtubeCookieSource.read();
            if (current.path !== source.path || current.revision !== source.revision) throw new Error('COOKIE_SOURCE_CHANGED');
            return { ...options };
        };
        const videoUrl = youtubeRequests.lastBlockReason() === 'YOUTUBE_BOT_CHECK'
            ? 'https://www.youtube.com/watch?v=BAl1VQur4uI' : undefined;
        const result = await runYoutubePoProbe({ ytDlpExec, getOptions, signal, requestPolicy: youtubeRequests,
            videoUrl, query: 'JACK - J97 LƯU NIÊN Album TAM THÁI TỬ Track No.4', timeoutMs: 45000,
            verifyAudio: (bytes, audioSignal) => verifyMusicAudioSample(bytes, { signal: audioSignal, decode: spawnFfmpegAudio,
                spawn, ffmpegPath: getFfmpegPath(), voice: voiceLib, effects: AUDIO_EFFECTS }) });
        return { ...result, credentials: 'cookie_file', checkedAt: new Date().toISOString(),
            opusVerified: result.playback?.opusPacketReady === true && result.playback.ok === true,
            providerTokensIssued: youtubePoProvider.snapshot().tokensIssued || 0 };
    },
    onResult: result => {
        youtubePoVerification = { ...result, credentials: 'cookie_file' };
        console.log(`[YouTubeCookies] AUDIO_CHECK ${JSON.stringify(youtubePoVerification)}`);
    }
});
function getVerifiedYoutubeCookie() {
    if (!youtubeCookieVerifier.snapshot().playbackReady) return null;
    const source = youtubeCookieSource.read();
    return source.path && youtubeCookieVerifier.isVerified(source.revision) ? source : null;
}
function invalidateYoutubeCookieOnError(source, code) {
    if (source && ['AUTH_REQUIRED', 'INVALID_COOKIES', 'YOUTUBE_BOT_CHECK'].includes(code)) {
        youtubeCookieVerifier.invalidate(source.revision);
    }
}
process.once('exit', () => {
    youtubeDiagnosticController.abort(); youtubeCookieVerifier.stop(); youtubePoProvider.stop();
});
function getYoutubePoStatus() {
    const checked = youtubePoVerification;
    const outcomes = ['audio_received', 'http_403', 'auth_required', 'rate_limited', 'youtube_bot_check', 'youtube_busy', 'timeout', 'search_failed',
        'source_failed', 'search_empty', 'invalid_audio', 'invalid_configuration', 'invalid_input',
        'cancelled', 'aborted', 'interrupted'];
    return { ...youtubePoProvider.snapshot(), requestCooldown: youtubeRequests.status(), cookies: youtubeCookieSource.snapshot(),
        proxy: { ...youtubeProxy.status, session: youtubeProxyRotator.status(), relay: tailscaleRelay?.snapshot() ?? null },
        nativeGuestVerified: isVerifiedNativeYoutubeGuest(youtubeLinkVerification),
        cookieCheck: youtubeCookieVerifier.snapshot(), linkCheck: youtubeLinkVerification, verification: checked ? {
        ok: checked.ok === true,
        outcome: outcomes.includes(checked.outcome) ? checked.outcome : 'unknown',
        bytes: Math.max(0, Math.min(65536, Number(checked.bytes) || 0)),
        elapsedMs: Math.max(0, Math.min(60000, Number(checked.elapsedMs) || 0)),
        pluginLoaded: checked.pluginLoaded === true,
        tokenRequestObserved: checked.tokenRequestObserved === true,
        providerRequestFailed: checked.providerRequestFailed === true,
        mediaDownloadFailed: checked.mediaDownloadFailed === true,
        opusVerified: checked.opusVerified === true,
        accountCookiesRecognized: checked.accountCookiesRecognized === true,
        accountCookiesRejected: checked.accountCookiesRejected === true,
        downloadStarted: checked.downloadStarted === true,
        credentials: checked.credentials === 'cookie_file' ? 'cookie_file' : 'guest',
        searchResolved: checked.searchResolved === true
    } : null };
}

async function verifyFirstYoutubePoSetup() {
    // Một phép thử tải được chủ bot yêu cầu; receipt ngăn lặp lại mỗi restart.
    const receiptPath = path.join(__dirname, 'data', 'youtube-po', 'verification-2026-10-18-v3.json');
    try {
        if (fs.existsSync(receiptPath)) {
            youtubePoVerification = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
            return;
        }
        const result = await runYoutubePoProbe({ ytDlpExec, getOptions: getYtCommonOpts, requestPolicy: youtubeRequests,
            query: 'JACK - J97 LƯU NIÊN Album TAM THÁI TỬ Track No.4', timeoutMs: 45000 });
        youtubePoVerification = { checkedAt: new Date().toISOString(), ...result,
            providerTokensIssued: youtubePoProvider.snapshot().tokensIssued || 0 };
        fs.writeFileSync(`${receiptPath}.tmp`, JSON.stringify(youtubePoVerification), { mode: 0o600 });
        fs.renameSync(`${receiptPath}.tmp`, receiptPath);
        console.log(`[YouTubePO] AUDIO_CHECK ${JSON.stringify(youtubePoVerification)}`);
    } catch { console.warn('[YouTubePO] CHECK_FAILED'); }
}

// Thử tải binary/cài provider trong nền. Không đăng nhập YouTube hoặc mở cổng ngoài.
ensureYtDlpBinary().then(async available => {
    if (!available) return;
    const status = youtubePoEnabled ? await youtubePoProvider.start() : { ready: false };
    if (status.ready) {
        if (youtubePoCheckEnabled) await verifyFirstYoutubePoSetup();
        if (youtubeCookieCheckEnabled || youtubeRequests.lastBlockReason() === 'YOUTUBE_BOT_CHECK') youtubeCookieVerifier.start();
        // Chỉ chạy khi người vận hành đặt request công khai; receipt không lặp mỗi restart.
        runYoutubeLinkCheck({
            requestPath: path.join(__dirname, 'youtube-link-check.json'),
            receiptDir: path.join(__dirname, 'data', 'youtube-po', 'link-checks'),
            signal: youtubeDiagnosticController.signal,
            resolveTrack,
            probe: options => {
                return runYoutubePoProbe({ ytDlpExec, requestPolicy: youtubeRequests,
                    getOptions: youtubeProbeOptions(getYtCommonOpts, options?.client), ...options,
                    verifyAudio: (bytes, signal) => verifyMusicAudioSample(bytes, { signal, decode: spawnFfmpegAudio,
                        spawn, ffmpegPath: getFfmpegPath(), voice: voiceLib, effects: AUDIO_EFFECTS }) });
            }
        }).then(receipt => {
            if (!receipt) return;
            youtubeLinkVerification = receipt;
            console.log(`[YouTubeLink] CHECK ${JSON.stringify(receipt)}`);
        }).catch(() => console.warn('[YouTubeLink] CHECK_FAILED'));
    }
    // Request riêng cho SoundCloud: chuẩn bị packet thật rồi dọn, không vào voice.
    // Dùng đúng resolver/candidate của menu hiệu ứng; không chạy lại cùng receipt.
    runMusicEffectCheck({
        requestPath: path.join(__dirname, 'music-effect-check.json'),
        receiptDir: path.join(__dirname, 'data', 'music-effect-checks'),
        signal: youtubeDiagnosticController.signal,
        resolveMedia: (track, { signal }) => effectMediaResolver.resolve(track.url, { signal, cacheKey: 'soundcloud' }),
        createCandidate: (media, { positionSec, effectKey, signal }) => createDirectAudioCandidate({
            media, seekSec: positionSec, effectFilter: AUDIO_EFFECTS[effectKey]?.af || '',
            ffmpegPath: getFfmpegPath(), spawn,
            createAudioResource: voiceLib.createAudioResource, StreamType: voiceLib.StreamType,
            StartupAudioBuffer, PcmFrameChunker, signal
        })
    }).then(receipt => {
        if (receipt) console.log(`[MusicEffect] CHECK ${JSON.stringify(receipt)}`);
    }).catch(() => console.warn('[MusicEffect] CHECK_FAILED'));
}).catch(() => console.warn('[YouTubePO] SETUP_FAILED'));

// Bot chạy PM2 liên tục nhiều ngày/tuần không restart, nên phải kiểm tra lại định kỳ:
// chỉ kiểm tra lúc khởi động thì binary sẽ cũ dần và YouTube bắt đầu trả về HTTP 403 hàng loạt.
// Lần gọi lại rất rẻ vì ensureYtDlpBinary() thoát ngay khi binary còn mới.
setInterval(() => ensureYtDlpBinary().catch(() => null), 6 * 60 * 60 * 1000).unref();

// guildId -> { connection, player, voiceChannelId, textChannel, queue, current, currentResource, currentProcess, volume, loop, nowPlayingMessage, idleTimeout }
const musicQueues = new Map();
const writeMusicPanel = createMusicPanelWriter({ getQueue: guildId => musicQueues.get(guildId), buildPayload: buildMusicPayload });
function refreshMusicPanel(mq) {
    if (!mq) return Promise.resolve(null);
    return writeMusicPanel(mq.guildId || mq.textChannel?.guild?.id);
}
async function refreshMusicInteraction(interaction, mq) {
    // Bảng chính đi qua cùng hàng ghi với timer để không ghi chồng REST.
    if (interaction.message?.id !== mq.nowPlayingMessage?.id) return interaction.update(buildMusicPayload(mq));
    await interaction.deferUpdate();
    return refreshMusicPanel(mq);
}
const broadcastDrafts = new Map();

// guildId -> { connection, player, voiceChannelId, queue, speaking, idleTimeout }
const ttsQueues = new Map();

function isMusicReady() { return !!(voiceLib && ytDlpExec); }
function isTtsReady() { return !!(voiceLib && googleTTS); }

function formatDuration(seconds) {
    if (!seconds || seconds <= 0) return 'Trực tiếp/??:??';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
}

const YT_URL_REGEX = /^https?:\/\/(www\.|m\.)?(youtube\.com|youtu\.be|music\.youtube\.com)\//i;

// Chuẩn hóa link YouTube về dạng gọn `https://www.youtube.com/watch?v=ID`.
// LÝ DO: link chia sẻ từ app điện thoại thường có dạng `youtu.be/ID?si=xxxx` (tham số
// theo dõi `si=`) hoặc kèm `&list=...&t=...` — vài trường hợp làm yt-dlp hiểu nhầm là
// playlist/hiểu sai video -> báo lỗi "không tìm được". Ta bóc lấy đúng 11 ký tự video ID
// rồi dựng lại link sạch, bỏ hết tham số theo dõi. Không khớp được thì trả về link gốc.
function normalizeYoutubeUrl(rawUrl) {
    const input = String(rawUrl || '').trim();
    try {
        const u = new URL(input);
        const host = u.hostname.replace(/^www\.|^m\./i, '').toLowerCase();
        let videoId = null;
        if (host === 'youtu.be') {
            videoId = u.pathname.split('/').filter(Boolean)[0] || null;
        } else if (host === 'youtube.com' || host === 'music.youtube.com') {
            if (u.pathname === '/watch') {
                videoId = u.searchParams.get('v');
            } else if (u.pathname.startsWith('/shorts/') || u.pathname.startsWith('/embed/') || u.pathname.startsWith('/live/')) {
                videoId = u.pathname.split('/').filter(Boolean)[1] || null;
            }
        }
        if (videoId && /^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
            return `https://www.youtube.com/watch?v=${videoId}`;
        }
    } catch { /* URL không parse được -> giữ nguyên link gốc để yt-dlp tự xử lý */ }
    return input;
}

function getCookieFilePath() {
    const source = youtubeCookieSource.read();
    return source.status.hasAuthCookies ? source.path : null;
}

function getMusicSourceCacheKey() {
    return `${youtubeCookieSource.read().revision}:po-${youtubePoProvider.snapshot().clientRevision}`;
}

// Dùng bộ client hiện hành của yt-dlp và Node để xử lý challenge JavaScript.
// Loại web_embedded khỏi default vì YouTube đang thử nghiệm 403/DRM riêng cho
// client này trên một số IP. Nội dung công khai không nên gửi kèm cookie tài khoản.
const YT_EXTRACTOR_ARGS = 'youtube:player_client=default,-web_embedded';
const YT_DOWNLOAD_EXTRACTOR_ARGS = YT_EXTRACTOR_ARGS;

// 🔁 Lượt tải chính dùng default nhưng loại web_embedded. Guest web_embedded
// được thử riêng trong recovery để không mang cookie tài khoản vào URL công khai.
const YT_DOWNLOAD_CLIENT_FALLBACKS = [
    'youtube:player_client=default,-web_embedded'
];

// Một số IP bị YouTube từ chối các URL DASH googlevideo nhưng vẫn cho phép
// playlist HLS. HLS trả audio AAC/MP4 qua nhiều fragment nên phải đi qua
// FFmpeg; không dùng demux passthrough như luồng WebM/Opus bình thường.
const YT_HLS_AUDIO_FORMAT =
    'bestaudio[protocol=m3u8_native]/bestaudio[protocol=m3u8]';

function normalizeMusicMatchText(value) {
    return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ').trim();
}

function chooseSoundcloudResult(entries, query, { author = '', duration = 0 } = {}) {
    return rankSoundcloudResult(entries, query, { author, duration });
}

async function searchSoundcloud(query, hints = {}) {
    if (!ytDlpExec) return null;
    try {
        // Fallback có hạn ngắn hơn nguồn chính để phòng thoại không im lặng
        // thêm một chu kỳ dài. Bỏ cấu hình yt-dlp ngoài dự án trên hosting.
        const timeoutMs = Number.isFinite(hints.timeoutMs)
            ? Math.max(2500, Math.min(7000, Math.floor(hints.timeoutMs)))
            : 8000;
        const info = await ytDlpExec(`scsearch5:${String(query || '').slice(0, 140)}`, {
            dumpSingleJson: true,
            // Chỉ lấy metadata của năm kết quả; chưa extract format/audio
            // cả năm bài trước khi chọn đúng một bài để phát.
            flatPlaylist: true,
            noPlaylist: true,
            skipDownload: true,
            noWarnings: true,
            ignoreConfig: true
        }, { timeout: timeoutMs });
        const entries = Array.isArray(info?.entries) ? info.entries.filter(Boolean) : (info ? [info] : []);
        const item = chooseSoundcloudResult(entries, query, hints);
        if (!item || (!item.url && !item.webpage_url)) return null;
        return {
            title: item.title || query,
            url: item.webpage_url || item.url,
            duration: Number(item.duration) || 0,
            thumbnail: item.thumbnail || null,
            author: item.uploader || item.artist || item.creator || null,
            source: 'SoundCloud'
        };
    } catch {
        return null;
    }
}

// YouTube thường đặt thêm "(VNN Mix)", "/ Audio Lyrics", "Official Audio"
// vào tiêu đề. Giữ chúng trong truy vấn SoundCloud khiến kết quả rỗng dù bản
// nhạc gốc vẫn tồn tại. Dùng một truy vấn gọn cho lần fallback duy nhất để
// không kéo dài thời gian chờ khi nguồn YouTube bị 403.
function buildSoundcloudFallbackQuery(title, author = '') {
    const raw = String(title || '').trim();
    let cleaned = raw
        // Bỏ nhãn quảng bá trong ngoặc. Loại bản thu được thêm lại bên dưới
        // để vẫn giữ yêu cầu remix/slowed khi nó nằm trong dấu ngoặc.
        .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
        .replace(/\b(?:official\s+)?(?:audio|lyrics|lyric\s+video|music\s+video|mv|4k)\b/gi, ' ')
        .replace(/\b(?:tiktok|viral|trend|full\s+version)\b.*$/i, ' ')
        .replace(/[|/]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const artist = String(author || '').replace(/[|/]+/g, ' ').replace(/\s+/g, ' ').trim();
    // Tránh lặp nghệ sĩ ở cả đầu lẫn cuối truy vấn. Chỉ bỏ đúng cụm nghệ sĩ,
    // vẫn giữ nguyên chữ và dấu tiếng Việt trong tên bài.
    if (artist) {
        const escaped = artist.split(/\s+/).filter(Boolean)
            .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*[-–—|/]?\\s*');
        if (escaped) cleaned = cleaned.replace(new RegExp(`(?:^|[\\s-–—|/])${escaped}(?=$|[\\s-–—|/])`, 'ig'), ' ');
    }
    cleaned = cleaned.replace(/\s+/g, ' ').replace(/^[\s\-–—|/]+|[\s\-–—|/]+$/g, '').trim();
    // Tiêu đề mix/TikTok dài thường ghép nhiều tên bài và từ quảng bá.
    // Dùng cụm đầu làm khóa tìm kiếm nhưng giữ rõ loại bản thu đã yêu cầu.
    const titleWords = (cleaned || raw).split(/\s+/).filter(Boolean).slice(0, 8);
    let titleKey = titleWords.join(' ').replace(/\s+(?:x|feat|ft)$/i, '');
    for (const variant of ['remix', 'cover', 'karaoke', 'instrumental', 'slowed', 'reverb', 'nightcore', 'sped up']) {
        const pattern = new RegExp(`\\b${variant.replace(' ', '\\s+')}\\b`, 'i');
        if (pattern.test(raw) && !pattern.test(titleKey)) titleKey += ` ${variant}`;
    }
    const query = [artist, titleKey].filter(Boolean).join(' ').trim();
    return query.slice(0, 140) || raw.slice(0, 140);
}

function getYtCommonOpts(clientArgs = YT_EXTRACTOR_ARGS, { useCookies = false, nativeClient = false } = {}) {
    // yt-dlp-exec đổi boolean false thành --no-<flag>; noCheckCertificates:false
    // thành --no-no-check-certificates không hợp lệ. Bỏ flag để giữ xác thực TLS mặc định.
    const opts = {
        noWarnings: true,
        ignoreConfig: true,
        preferFreeFormats: true,
        jsRuntimes: 'node',
        remoteComponents: 'ejs:github',
        ...youtubePoProvider.options(clientArgs, { nativeClient }),
        // YouTube signs the googlevideo URL with the address used while
        // extracting it. Keep metadata extraction on the same IPv4 path as
        // the streaming process; otherwise dual-stack hosts can extract over
        // IPv6 and download over IPv4 (or vice versa), which is rejected as
        // HTTP 403 even though the video is public and playable.
        forceIpv4: true
    };
    // Cookie tài khoản chỉ dành cho video cần xác thực. Gửi cookie cho mọi
    // video công khai làm session dễ bị YouTube đánh dấu và trả 403 hàng loạt.
    const c = useCookies ? getCookieFilePath() : null;
    if (c) opts.cookies = c;
    return opts;
}

// Số kết quả sẽ lấy khi tìm bằng từ khóa — lấy nhiều hơn 1 để có cái mà "lược bỏ"
// nếu vài kết quả đầu bị riêng tư / giới hạn độ tuổi / không khả dụng.
const SEARCH_CANDIDATE_COUNT = 5;

// Kiểm tra 1 video có bị chặn phát (riêng tư / giới hạn độ tuổi / cần đăng nhập / không khả dụng) hay không.
function isBlockedVideo(info) {
    if (!info) return true;
    const availability = String(info.availability || '').toLowerCase();
    if (['private', 'needs_auth', 'subscriber_only', 'premium_only'].includes(availability)) return true;
    if (Number(info.age_limit) > 0) return true; // Giới hạn độ tuổi (thường là 18+)
    return false;
}

function toTrack(info) {
    return {
        title: info.title || 'Không rõ tiêu đề',
        url: info.webpage_url || info.original_url || `https://www.youtube.com/watch?v=${info.id}`,
        duration: Number(info.duration) || 0,
        thumbnail: info.thumbnail || (Array.isArray(info.thumbnails) ? info.thumbnails[info.thumbnails.length - 1]?.url : null) || null,
        // Nghệ sĩ/kênh + nguồn — hiển thị trong panel "Đang phát" cao cấp (không bắt buộc, có thì đẹp hơn)
        author: info.uploader || info.channel || info.artist || info.creator || null,
        source: prettySourceName(info.extractor_key || info.extractor || info.ie_key)
    };
}

// Đổi tên extractor kỹ thuật của yt-dlp thành tên nguồn dễ đọc để hiển thị trên panel.
function prettySourceName(raw) {
    if (!raw) return 'YouTube';
    const s = String(raw).toLowerCase();
    if (s.includes('youtube')) return 'YouTube';
    if (s.includes('soundcloud')) return 'SoundCloud';
    if (s.includes('bandcamp')) return 'Bandcamp';
    if (s.includes('twitch')) return 'Twitch';
    if (s.includes('vimeo')) return 'Vimeo';
    if (s.includes('spotify')) return 'Spotify';
    return raw;
}

// Tìm bài hát bằng yt-dlp: nếu là link YouTube hợp lệ thì lấy info trực tiếp,
// ngược lại nhờ yt-dlp tìm kiếm trên YouTube (ytsearchN:) rồi tự động BỎ QUA những
// kết quả riêng tư / giới hạn độ tuổi / cần đăng nhập, chỉ trả về kết quả đầu tiên phát được.
// ⏱️ Timeout cho mỗi lệnh yt-dlp lấy metadata: nếu YouTube/host chậm hoặc treo, execa sẽ
// kill tiến trình và ném lỗi thay vì để "Đang tìm bài hát..." kẹt vô hạn.
const YT_META_TIMEOUT_MS = youtubeTimeouts.metadataMs;

async function searchYoutube(query) {
    const isDirectUrl = YT_URL_REGEX.test(query.trim());

    // Link đã chỉ rõ video: metadata nhẹ không cần extract format/PO lần thứ nhất.
    // Đường audio phía dưới vẫn kiểm tra quyền truy cập và nguồn YouTube đã chọn.
    if (isDirectUrl) {
        const cleanUrl = normalizeYoutubeUrl(query.trim()); // Bỏ ?si=, &list=... để yt-dlp không hiểu nhầm
        return resolveYoutubeDirectTrack({ url: cleanUrl,
            acquireRequest: youtubeRequests.acquire,
            onRateLimit: retryAfter => youtubeRequests.observe('HTTP Error 429', retryAfter)
        });
    }

    // 🚀 TÌM BẰNG TỪ KHÓA — TỐI ƯU TỐC ĐỘ:
    // BƯỚC 1: tìm NHANH bằng flatPlaylist — chỉ đọc trang kết quả tìm kiếm để lấy id/tên/thời lượng,
    // KHÔNG trích xuất đầy đủ (format/URL) cho từng video. Đây là điểm khác biệt lớn: lệnh cũ
    // ytsearch5 + dumpSingleJson phải extract ĐẦY ĐỦ cả 5 video (mỗi video gọi API android/ios/web
    // lấy mọi định dạng) -> cực chậm, gây kẹt "Đang tìm bài hát...".
    const flat = await extractMusicMetadata(`ytsearch${SEARCH_CANDIDATE_COUNT}:${query}`, {
        dumpSingleJson: true,
        flatPlaylist: true,   // chỉ lấy metadata nhẹ, không trích format từng video
        skipDownload: true,
        ignoreErrors: true,
        ...getYtCommonOpts()
    }, { timeout: YT_META_TIMEOUT_MS });

    const flatEntries = (flat?.entries || []).filter(Boolean);
    if (flatEntries.length === 0) return null;

    // BƯỚC 2: chuyển đổi trực tiếp metadata từ flatPlaylist sang track để PHÁT NGAY LẬP TỨC
    // (Bỏ qua khâu gọi yt-dlp lần 2 để parse format từng video -> tiết kiệm 3-5 giây mỗi bài)
    for (const entry of flatEntries) {
        const vid = entry.id || entry.url;
        if (!vid) continue;
        return toTrack(entry);
    }

    return null; // Không còn kết quả nào phát được
}

// =====================================================================
// 🌐 NGUỒN NHẠC — YouTube, SoundCloud và các nhà cung cấp trong musicSources.js.
// Spotify dùng oEmbed công khai để tìm bản phát trên YouTube.
// =====================================================================

const SPOTIFY_URL_REGEX = /^https?:\/\/(open\.)?spotify\.com\//i;

// GET 1 URL và parse JSON (dùng cho Spotify oEmbed). Trả null nếu lỗi. KHÔNG gửi token/dữ liệu nhạy cảm.
function httpGetJson(fullUrl) {
    return new Promise((resolve) => {
        let u;
        try { u = new URL(fullUrl); } catch { return resolve(null); }
        if (u.protocol !== 'https:') return resolve(null); // chỉ HTTPS
        const req = https.request({
            hostname: u.hostname,
            path: u.pathname + u.search,
            method: 'GET',
            headers: { 'User-Agent': 'MimiBot/1.0', 'Accept': 'application/json' }
        }, (res) => {
            if (res.statusCode !== 200) { res.resume(); return resolve(null); }
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => { try { resolve(JSON.parse(data)); } catch { resolve(null); } });
        });
        req.on('error', () => resolve(null));
        req.setTimeout(8000, () => { try { req.destroy(); } catch {} resolve(null); });
        req.end();
    });
}

// Lấy tên bài từ link Spotify qua oEmbed CÔNG KHAI (không cần API key). Trả chuỗi tìm kiếm hoặc null.
async function resolveSpotifyQuery(spotifyUrl) {
    const clean = spotifyUrl.split('?')[0]; // bỏ tham số theo dõi
    const data = await httpGetJson(`https://open.spotify.com/oembed?url=${encodeURIComponent(clean)}`);
    // oEmbed trả { title } — với track thường là "Tên bài", đủ để tìm trên YouTube.
    if (data && data.title) return String(data.title).trim();
    return null;
}

// Phát 1 URL nguồn khác YouTube trực tiếp qua yt-dlp (SoundCloud/Bandcamp/Twitch/Vimeo/link tĩnh...).
async function resolveDirectUrl(url) {
    const info = await extractMusicMetadata(validateMusicUrl(url), {
        dumpSingleJson: true,
        noPlaylist: true,      // link set/album -> chỉ lấy bài đầu để tránh nhồi hàng đợi ngoài ý muốn
        skipDownload: true,
        noWarnings: true
    }, { timeout: YT_META_TIMEOUT_MS });
    if (!info) return null;
    // Một số nguồn trả entries (playlist) -> lấy entry đầu
    const item = info.entries && info.entries.length ? info.entries[0] : info;
    if (!item || (!item.url && !item.webpage_url && !item.id)) return null;
    return {
        title: item.title || 'Không rõ tiêu đề',
        url: item.webpage_url || item.original_url || url,
        duration: Number(item.duration) || 0,
        thumbnail: item.thumbnail || (Array.isArray(item.thumbnails) ? item.thumbnails[item.thumbnails.length - 1]?.url : null) || null,
        author: item.uploader || item.channel || item.artist || item.creator || null,
        source: String(item.extractor_key || item.extractor || item.ie_key || '').toLowerCase().includes('soundcloud')
            ? 'SoundCloud'
            : String(item.extractor_key || item.extractor || item.ie_key || '').toLowerCase().includes('bandcamp')
                ? 'Bandcamp'
                : String(item.extractor_key || item.extractor || item.ie_key || '').toLowerCase().includes('twitch')
                    ? 'Twitch'
                    : 'Nguồn ngoài YouTube'
    };
}

// 🎯 Bộ giải mã nguồn TỔNG QUÁT: nhận query (từ khóa hoặc URL bất kỳ) -> trả 1 track phát được.
// Ưu tiên: YouTube (logic cũ, chống 403) -> Spotify (oEmbed -> tìm YouTube) -> nguồn yt-dlp khác -> tìm YouTube.
async function resolveTrackUncached(query, preferredSource = 'youtube') {
    let q = String(query || '').trim();
    if (!q) return null;
    if (/^sc:\s*/i.test(q)) { q = q.replace(/^sc:\s*/i, ''); preferredSource = 'soundcloud'; }
    if (/^yt:\s*/i.test(q)) { q = q.replace(/^yt:\s*/i, ''); preferredSource = 'youtube'; }
    if (!q) return null;
    if (/^https?:\/\//i.test(q)) q = validateMusicUrl(q);
    if (YT_URL_REGEX.test(q)) return searchYoutube(q);
    if (SPOTIFY_URL_REGEX.test(q)) {
        const term = await resolveSpotifyQuery(q);
        if (!term) throw new Error('Không đọc được thông tin bài hát từ link Spotify này.');
        const track = await searchYoutube(term);
        if (track) track.sourceNote = `Spotify → YouTube: ${term}`;
        return track;
    }
    if (/^https?:\/\//i.test(q)) return resolveDirectUrl(q);
    if (preferredSource === 'soundcloud') return searchSoundcloud(q);
    if (preferredSource !== 'auto') return searchYoutube(q);
    try {
        const track = await searchYoutube(q);
        if (track) return track;
    } catch { /* Thử nguồn dự phòng cho chế độ tự động. */ }
    return searchSoundcloud(q);
}

// Chỉ giữ metadata trong RAM; không cache URL audio có chữ ký hoặc ghi dữ liệu host.
const musicSearchCache = createMusicSearchCache();
async function resolveTrack(query, preferredSource = 'youtube') {
    let q = String(query || '').trim();
    if (/^sc:\s*/i.test(q)) { q = q.replace(/^sc:\s*/i, ''); preferredSource = 'soundcloud'; }
    if (/^yt:\s*/i.test(q)) { q = q.replace(/^yt:\s*/i, ''); preferredSource = 'youtube'; }
    if (!q) return null;
    const queryKey = /^https?:\/\//i.test(q)
        ? (YT_URL_REGEX.test(q) ? normalizeYoutubeUrl(q) : new URL(q).href)
        : q.normalize('NFC').replace(/\s+/g, ' ').toLowerCase();
    const cacheKey = `${preferredSource}:${queryKey}`;
    return musicSearchCache.resolve(cacheKey, async () => applySourcePolicy(
        await resolveTrackUncached(q, preferredSource), preferredSource, { directYoutube: YT_URL_REGEX.test(q) }
    ));
}

// Nhận playlist tường minh từ URL, giữ hành vi tìm bài đơn bằng tên.
async function resolveMusicRequest(query, preferredSource = 'youtube') {
    const playlist = await resolvePlaylist(query, { extract: extractMusicMetadata, youtubeOptions: getYtCommonOpts(), preferredSource });
    if (playlist) return playlist;
    const track = await resolveTrack(query, preferredSource);
    return track ? { tracks: [track], title: track.title, limited: false } : null;
}

// Trích ID video (11 ký tự) từ 1 URL YouTube; null nếu không phải link YouTube nhận dạng được.
function extractYoutubeId(rawUrl) {
    const input = String(rawUrl || '').trim();
    try {
        const u = new URL(input);
        const host = u.hostname.replace(/^www\.|^m\./i, '').toLowerCase();
        let id = null;
        if (host === 'youtu.be') id = u.pathname.split('/').filter(Boolean)[0] || null;
        else if (host === 'youtube.com' || host === 'music.youtube.com') {
            if (u.pathname === '/watch') id = u.searchParams.get('v');
            else if (u.pathname.startsWith('/shorts/') || u.pathname.startsWith('/embed/') || u.pathname.startsWith('/live/')) {
                id = u.pathname.split('/').filter(Boolean)[1] || null;
            }
        }
        return (id && /^[a-zA-Z0-9_-]{11}$/.test(id)) ? id : null;
    } catch { return null; }
}

// 📻 AUTOPLAY RADIO: dựa trên bài vừa phát, lấy danh sách "YouTube Mix" (playlist RD<id>)
// rồi chọn bài ĐẦU TIÊN chưa từng phát trong phiên. Trả về track hoặc null nếu không tìm được.
// `playedUrls` là Set các url đã phát để tránh lặp lại vòng tròn.
async function findRadioTrack(seedTrack, playedUrls) {
    if (!seedTrack) return null;
    const seedId = extractYoutubeId(seedTrack.url);
    if (!seedId) return null; // Chỉ hỗ trợ radio cho nguồn YouTube (nguồn khác bỏ qua an toàn)
    const mixUrl = `https://www.youtube.com/watch?v=${seedId}&list=RD${seedId}`;
    let raw;
    try {
        raw = await extractMusicMetadata(mixUrl, {
            dumpSingleJson: true,
            flatPlaylist: true,   // chỉ lấy metadata nhẹ (id/title), không trích stream từng bài
            skipDownload: true,
            playlistItems: '1-25',
            ignoreErrors: true,
            ...getYtCommonOpts()
        }, { timeout: YT_META_TIMEOUT_MS });
    } catch { return null; }
    const entries = raw?.entries ? raw.entries : [];
    for (const e of entries) {
        const vid = e?.id;
        if (!vid || !/^[a-zA-Z0-9_-]{11}$/.test(vid)) continue;
        if (vid === seedId) continue; // bỏ chính bài gốc
        const url = `https://www.youtube.com/watch?v=${vid}`;
        if (playedUrls && playedUrls.has(url)) continue; // đã phát rồi -> bỏ để không lặp
        return {
            title: e.title || 'Không rõ tiêu đề',
            url,
            duration: Number(e.duration) || 0,
            thumbnail: (Array.isArray(e.thumbnails) ? e.thumbnails[e.thumbnails.length - 1]?.url : null) || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
            author: e.uploader || e.channel || null, // hiển thị nghệ sĩ/kênh trên panel
            source: 'YouTube'                          // radio chỉ lấy từ YouTube Mix
        };
    }
    return null;
}

// =====================================================================
// 🎤 LỜI BÀI HÁT (LYRICS) — dùng lrclib.net (API công khai MIỄN PHÍ, KHÔNG cần API key).
// ---------------------------------------------------------------------
// lrclib trả cả synced (LRC có timestamp) và plainLyrics. Ta ưu tiên plainLyrics để hiển thị.
// Không lộ thông tin nhạy cảm, không cần token — an toàn để gọi từ server.
// =====================================================================

// Làm sạch tiêu đề YouTube để tăng tỉ lệ khớp lyrics: bỏ "(Official Video)", "[MV]", "Lyrics", "ft. ..." v.v.
function cleanTrackTitle(raw) {
    let t = String(raw || '');
    // Bỏ nội dung trong ngoặc () và [] (thường là "Official MV", "Lyrics", "4K"...)
    t = t.replace(/\([^)]*\)/g, ' ').replace(/\[[^\]]*\]/g, ' ');
    // Bỏ các từ khóa nhiễu phổ biến
    t = t.replace(/\b(official|video|audio|mv|m\/v|lyrics?|lyric video|visualizer|hd|hq|4k|full|cover|remix|live|acoustic)\b/gi, ' ');
    // Bỏ "ft."/"feat." và phần sau
    t = t.replace(/\b(ft\.?|feat\.?)\b.*$/i, ' ');
    return t.replace(/[|｜–—-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// Tách "Nghệ sĩ - Tên bài" thành { artist, title } nếu có dấu gạch; ngược lại artist rỗng.
function splitArtistTitle(raw) {
    const s = String(raw || '');
    const m = s.match(/^(.+?)\s*[-–—|]\s*(.+)$/);
    if (m) return { artist: cleanTrackTitle(m[1]), title: cleanTrackTitle(m[2]) };
    return { artist: '', title: cleanTrackTitle(s) };
}

// Gọi 1 URL lrclib, trả về object JSON đã parse (hoặc null nếu lỗi/không có).
function lrclibRequest(pathAndQuery) {
    return new Promise((resolve) => {
        const options = {
            hostname: 'lrclib.net',
            path: pathAndQuery,
            method: 'GET',
            headers: {
                // lrclib yêu cầu User-Agent nhận dạng ứng dụng (theo hướng dẫn API của họ)
                'User-Agent': 'MimiBot Discord Music Bot (https://github.com/TranNhan09082003/D-n-MimiBot)',
                'Accept': 'application/json'
            }
        };
        const req = https.request(options, (res) => {
            if (res.statusCode !== 200) { res.resume(); return resolve(null); }
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => { try { resolve(JSON.parse(data)); } catch { resolve(null); } });
        });
        req.on('error', () => resolve(null));
        req.setTimeout(8000, () => { try { req.destroy(); } catch {} resolve(null); });
        req.end();
    });
}

// Tìm lời bài hát cho 1 track. Thử /api/get (khớp chính xác) rồi /api/search (mờ).
// Trả { plain, synced, trackName, artistName } hoặc null nếu không tìm thấy.
async function fetchLyrics(track) {
    if (!track) return null;
    const parsed = splitArtistTitle(track.title);
    const title = parsed.title || cleanTrackTitle(track.title);
    const artist = parsed.artist;
    const dur = Number(track.duration) || 0;

    // 1) Thử khớp chính xác nếu đã tách được nghệ sĩ + có thời lượng
    if (artist && title) {
        const q = `/api/get?track_name=${encodeURIComponent(title)}&artist_name=${encodeURIComponent(artist)}` +
            (dur > 0 ? `&duration=${dur}` : '');
        const exact = await lrclibRequest(q);
        if (exact && (exact.plainLyrics || exact.syncedLyrics)) {
            return { plain: exact.plainLyrics || '', synced: exact.syncedLyrics || '', trackName: exact.trackName || title, artistName: exact.artistName || artist };
        }
    }

    // 2) Tìm mờ theo từ khóa (title + artist nếu có)
    const searchTerm = (artist ? `${artist} ${title}` : title).trim();
    const results = await lrclibRequest(`/api/search?q=${encodeURIComponent(searchTerm)}`);
    if (Array.isArray(results)) {
        // Ưu tiên kết quả có plainLyrics và (nếu biết thời lượng) gần khớp thời lượng nhất
        const withLyrics = results.filter(r => r && (r.plainLyrics || r.syncedLyrics));
        if (withLyrics.length > 0) {
            let best = withLyrics[0];
            if (dur > 0) {
                best = withLyrics.reduce((a, b) =>
                    Math.abs((b.duration || 0) - dur) < Math.abs((a.duration || 0) - dur) ? b : a, withLyrics[0]);
            }
            return { plain: best.plainLyrics || '', synced: best.syncedLyrics || '', trackName: best.trackName || title, artistName: best.artistName || artist };
        }
    }
    return null;
}

// 🎤 Payload hiển thị lời bài hát dạng Components V2. Lyrics dài -> cắt an toàn theo giới hạn ký tự.
// Mỗi TextDisplay của Discord tối đa ~4000 ký tự; ta cắt phần lời còn ~3500 để chừa chỗ tiêu đề.
function buildLyricsPayload(title, lyric, sourceNote = '') {
    const container = new ContainerBuilder().setAccentColor(0x1DB954);
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`## Lời bài hát\n### ${title}`));
    container.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small));
    let body = String(lyric || '').trim();
    const LIMIT = 3500;
    let truncated = false;
    if (body.length > LIMIT) { body = body.slice(0, LIMIT); truncated = true; }
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(body || '*Không có nội dung lời.*'));
    if (truncated || sourceNote) {
        container.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small));
        const foot = [truncated ? '-# Lời quá dài, đã hiển thị phần đầu.' : '', sourceNote ? `-# ${sourceNote}` : '']
            .filter(Boolean).join('\n');
        container.addTextDisplayComponents(new TextDisplayBuilder().setContent(foot));
    }
    return { components: [container], flags: MessageFlags.IsComponentsV2 };
}

// Ảnh dự phòng khi bài hát không có thumbnail (ThumbnailBuilder yêu cầu URL hợp lệ, null sẽ lỗi)
const MUSIC_FALLBACK_THUMB = 'https://i.imgur.com/OaJ8Yqp.png';

// =====================================================================
// 🎨 GIAO DIỆN NHẠC CAO CẤP — bộ emoji nút bấm + thanh tiến trình dạng con trượt
// ---------------------------------------------------------------------
// MUSIC_EMOJI giữ key tương thích với builder cũ. Bộ chuẩn hóa dùng emoji ứng dụng
// chung ở mọi server; khi chưa cấp được biểu cảm thì giữ chữ và thao tác.
// =====================================================================
const MUSIC_EMOJI = {
    play:       '▶️',
    pause:      '⏸️',
    skip:       '⏭️',
    stop:       '⏹️',
    loopOff:    '🔁',
    loopTrack:  '🔂',
    loopQueue:  '🔁',
    voldown:    '🔉',
    volup:      '🔊',
    queue:      '📋',
    fav:        '💖',
    autoplay:   '📻',
    stay247:    '♾️',
    effect:     '🎛️',
    lyrics:     '🎤',
    seekback:   '⏪',
    seekfwd:    '⏩',
    restart:    '🔄',
    shuffle:    '🔀',
    clear:      '🗑️',
    music:      '🎧',
    disc:       '💿',
    dot:        '•'
};

// =====================================================================
// PROFILE_EMOJI giữ key trang trí thẻ cũ; biểu cảm thực do provisioning ghi lại.
// =====================================================================
const PROFILE_EMOJI = {
    user:     '👤',
    level:    '🏆',
    coin:     '💰',
    xp:       '📊',
    heart:    '💗',
    ring:     '💍',
    image:    '🖼️',
    id:       '🆔',
    info:     '📋',
    stats:    '📈',
    crown:    '👑',
    diamond:  '💎',
    dot:      '◈',
    arrow:    '▸',
    check:    '✅',
    sparkle:  '✨',
    fire:     '🔥',
    shield:   '🛡️',
    bar_full: '█',
    bar_empty:'░',
};




// Bọc lỗi để một biểu cảm hỏng không làm sập cả panel; transport chuẩn hóa về bộ Mimi.
function applyBtnEmoji(button, key) {
    const e = MUSIC_EMOJI[key];
    if (!e) return button;
    try { button.setEmoji(e); } catch { /* emoji không hợp lệ -> giữ nút không emoji */ }
    return button;
}

// 🎨 Tự cấp Application Emoji cho MimiBot (không cần quyền ManageGuildExpressions ở từng server —
// emoji gắn với chính APPLICATION nên hiện ở mọi server bot có mặt). Cơ chế:
//   - Nếu trên HOST có thư mục assets/emojis/<key>.(png|gif|webp) thì upload làm Application Emoji,
//     rồi ghi đè MUSIC_EMOJI[key] = '<:tên:id>' (hoặc '<a:tên:id>' cho gif động).
//   - Emoji đã tồn tại (theo tên) thì DÙNG LẠI, không tạo trùng.
//   - Emoji chưa được cấp -> giữ chữ, báo coverage và thử lại hữu hạn ở nền.
// Toàn bộ bọc try/catch: thất bại 1 emoji không được làm sập bot lúc khởi động.
async function provisionAppEmojis() {
    return provisionCommunityEmojis(client, {
        assetDir: path.join(__dirname, 'assets', 'emojis'),
        maps: [MUSIC_EMOJI, PROFILE_EMOJI],
        logger: console
    });
}

let appEmojiProvisioning = null;
function startAppEmojiProvisioning() {
    // Chạy nền để rate-limit/lỗi Discord không chặn API và đăng ký lệnh lúc startup.
    if (appEmojiProvisioning) return appEmojiProvisioning;
    appEmojiProvisioning = (async () => {
        const retryDelays = [30_000, 120_000];
        for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
            try { await provisionAppEmojis(); }
            catch { console.warn('🎨 Chưa thể nạp trọn bộ emoji ứng dụng; Mimi tiếp tục bằng chữ.'); }
            const coverage = getEmojiCoverage();
            console.info(`🎨 Emoji ứng dụng: ${coverage.available}/${coverage.required} biểu cảm sẵn sàng (lượt ${attempt + 1}/3).`);
            if (coverage.artwork) console.info(`🎨 Artwork Emoji.gg: ${coverage.artwork.available}/${coverage.artwork.required} nhóm biểu tượng.`);
            if (coverage.complete) return coverage;
            if (attempt < retryDelays.length) await new Promise(resolve => {
                const timer = setTimeout(resolve, retryDelays[attempt]);
                timer.unref?.();
            });
        }
        const coverage = getEmojiCoverage();
        console.warn(`🎨 Bộ emoji chưa đủ; dùng chữ ở ${coverage.missing.length} mục: ${coverage.missing.join(', ')}.`);
        return coverage;
    })();
    return appEmojiProvisioning;
}


// =====================================================================
// 🎚️ 8 HIỆU ỨNG ÂM THANH — bộ lọc ffmpeg (dùng khi phát qua đường ffmpeg)
// ---------------------------------------------------------------------
// Mỗi hiệu ứng là 1 chuỗi filter `-af` của ffmpeg. 'none' = không lọc (phát gốc).
// Các hiệu ứng đổi tốc độ (nightcore/vaporwave/sped) làm thời lượng thực thay đổi,
// nên thanh tiến trình có thể lệch nhẹ — chấp nhận được.
// =====================================================================
// =====================================================================

// =====================================================================
// 🎨 DISCORD COMPONENTS V2 NATIVE CONTAINER (TYPE 17) + SEPARATORS (TYPE 14) + TEXTDISPLAY (TYPE 10)
// =====================================================================
// =====================================================================
// DISCORD COMPONENTS V2 NATIVE CONTAINER (TYPE 17) + SPECTOR SEPARATORS (TYPE 14) + TEXTDISPLAY (TYPE 10)
// Bảng cập nhật dùng emoji cộng đồng và bố cục Components V2 hiện hành.
// =====================================================================
const PRIMARY_UPDATE_CHANNEL_ID = '1527814721053655092';
const CURRENT_UPDATE_VERSION = '2026.10.16-ticket-panel';
const ANNOUNCED_UPDATES_FILE = path.join(__dirname, 'data', 'announced_updates.json');

function readAnnouncedUpdates() {
    try {
        if (!fs.existsSync(ANNOUNCED_UPDATES_FILE)) return {};
        return JSON.parse(fs.readFileSync(ANNOUNCED_UPDATES_FILE, 'utf8'));
    } catch {
        return {};
    }
}

function saveAnnouncedUpdates(data) {
    try {
        const dir = path.dirname(ANNOUNCED_UPDATES_FILE);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(ANNOUNCED_UPDATES_FILE, JSON.stringify(data, null, 2), 'utf8');
    } catch (e) {
        console.error('[Update] Lỗi lưu announced_updates.json:', e.message);
    }
}

// BỘ BIỂU CẢM TRANG TRÍ THÔNG BÁO DÙNG CHUNG CHO CỘNG ĐỒNG
function buildComponentsV2Announcement() {
    const E = COMMUNITY_EMOJI;
    return {
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: { parse: [] },
        components: [{
            type: 17, accent_color: 0x2DD4BF,
            components: [
                { type: 10, content: `# ${E.sparkle} Mimi • Cập nhật ngắn gọn
-# Phiên bản 1.4.0 • ${CURRENT_UPDATE_VERSION}` },
                { type: 14, divider: true, spacing: 1 },
                { type: 10, content: `### ${E.ticket} 1. Ticket linh hoạt hơn
Tạo panel Ticket riêng hoặc thêm nút vào tin cũ bằng \`tin_nhan_id\`. Mỗi lần thêm tối đa 5 nút, một tin nhắn tối đa 25 nút.` },
                { type: 14, divider: true, spacing: 1 },
                { type: 10, content: `### ${E.music} 2. Giao diện và nhạc
Bảng nhạc, hồ sơ, cấp độ và hướng dẫn dùng bố cục riêng; các thao tác giữ nguyên quyền và trạng thái phiên.` },
                { type: 14, divider: true, spacing: 1 },
                { type: 10, content: `### ${E.check} 3. Custom emoji đồng nhất
Nút và bảng Mimi dùng bộ emoji ứng dụng; bố cục cũ, quyền quản trị và dữ liệu Ticket vẫn được giữ.` },
                { type: 14, divider: true, spacing: 1 },
                { type: 10, content: `### ${E.info} 4. Mimi miễn phí cho cộng đồng
Nhạc, Ticket và các tính năng cộng đồng vẫn miễn phí. Xem danh sách lệnh hoặc vào máy chủ hỗ trợ để được hướng dẫn.` },
                { type: 1, components: [
                    { type: 2, style: 5, label: 'Website Mimi', url: WEB_BASE_URL, emoji: E.globe ? { name: E.globe } : undefined },
                    { type: 2, style: 5, label: 'Máy chủ hỗ trợ', url: SUPPORT_LINK, emoji: E.heart ? { name: E.heart } : undefined }
                ] },
                { type: 10, content: '-# Mimi • Bot cộng đồng miễn phí' }
            ]
        }]
    };
}

function buildChangelogAnnouncement() {
    return buildComponentsV2Announcement();
}

function canSendToChannel(channel, guild) {
    if (!channel || !channel.isTextBased?.() || channel.isThread?.()) return false;
    const me = guild.members.me;
    if (!me) return false;
    const perms = channel.permissionsFor(me);
    return perms?.has(PermissionFlagsBits.ViewChannel) && perms?.has(PermissionFlagsBits.SendMessages);
}

/**
 * Phát thông báo cập nhật tới kênh chính 1527814721053655092 và tự động nhận diện
 * các kênh update/thông báo ở mọi server khác mà bot đang tham gia.
 */
async function cleanupDuplicateAnnouncements() {
    let deletedCount = 0;
    const cleanedGuilds = [];

    // Helper: quét và dọn dẹp các thông báo cũ trong 1 channel, chỉ giữ lại 1 tin nhắn mới nhất
    async function purgeDuplicatesInChannel(channel) {
        if (!channel || !channel.isTextBased?.() || channel.isThread?.()) return 0;
        let purged = 0;
        try {
            const messages = await channel.messages.fetch({ limit: 40 }).catch(() => null);
            if (!messages) return 0;

            const botMsgs = messages
                .filter(m => m.author.id === client.user?.id)
                .sort((a, b) => b.createdTimestamp - a.createdTimestamp);

            let keptCurrent = false;
            for (const msg of botMsgs.values()) {
                const text = msg.content || JSON.stringify(msg.components || []);
                if (text.includes('BẢN CẬP NHẬT HỆ THỐNG') || text.includes('MIMI ECOSYSTEM') || text.includes('MIMI SHIELD')) {
                    const isCurrentVer = text.includes(CURRENT_UPDATE_VERSION);
                    // Giữ lại DUY NHẤT 1 bản mới nhất của phiên bản hiện tại (CURRENT_UPDATE_VERSION)
                    if (isCurrentVer && !keptCurrent) {
                        keptCurrent = true;
                        continue;
                    }

                    // Xóa các bản phiên bản cũ (2026.09.05, 2026.09.01...) hoặc các bản trùng lặp thừa
                    try {
                        await msg.delete();
                        purged++;
                        console.log(`[Cleanup] Đã thu hồi thông báo cũ/trùng ${msg.id} tại kênh #${channel.name}`);
                    } catch (e) {
                        console.error(`[Cleanup] Lỗi xoá ${msg.id}:`, e.message);
                    }
                }
            }
        } catch (e) {
            console.error(`[Cleanup] Lỗi quét kênh #${channel.name}:`, e.message);
        }
        return purged;
    }

    // 1. Dọn dẹp kênh chính
    try {
        const homeGuild = client.guilds.cache.get(HOME_GUILD_ID);
        const homeSettings = homeGuild && getGuildConfig(homeGuild.id);
        const primaryChannel = homeSettings?.notificationChannelId
            ? await notificationChannel(homeGuild, homeSettings)
            : await client.channels.fetch(PRIMARY_UPDATE_CHANNEL_ID).catch(() => null);
        if (primaryChannel) {
            const c = await purgeDuplicatesInChannel(primaryChannel);
            deletedCount += c;
        }
    } catch {}

    // 2. Dọn dẹp liên server trên toàn bộ máy chủ bot tham gia
    for (const guild of client.guilds.cache.values()) {
        try {
            const gConfig = getGuildConfig(guild.id);
            const candidateChannels = new Set();

            if (gConfig?.systemChannelId) {
                const ch = guild.channels.cache.get(gConfig.systemChannelId);
                if (ch) candidateChannels.add(ch);
            }
            if (guild.systemChannel) candidateChannels.add(guild.systemChannel);

            guild.channels.cache.forEach(c => {
                if (c.isTextBased?.() && !c.isThread?.() && /(update|updates|thong-bao|thông-báo|announcement|announcements|news|bot-update|changelog)/i.test(c.name)) {
                    candidateChannels.add(c);
                }
            });

            // Quét thêm kênh văn bản đầu tiên mà bot có quyền gửi (kênh fallback mà broadcast đã gửi đến)
            const fallbackCh = guild.channels.cache.find(c =>
                c.isTextBased?.() &&
                !c.isThread?.() &&
                c.type === ChannelType.GuildText &&
                canSendToChannel(c, guild)
            );
            if (fallbackCh) candidateChannels.add(fallbackCh);

            let guildPurged = 0;
            for (const ch of candidateChannels) {
                guildPurged += await purgeDuplicatesInChannel(ch);
            }
            if (guildPurged > 0) {
                deletedCount += guildPurged;
                cleanedGuilds.push({ guildId: guild.id, name: guild.name, count: guildPurged });
            }
        } catch (err) {
            console.error(`[Cleanup] Lỗi quét server ${guild.name}:`, err.message);
        }
    }

    console.log(`[Cleanup] Tổng kết thu hồi: Đã xoá ${deletedCount} thông báo trùng lặp trên toàn bộ server.`);
    return { deletedCount, cleanedGuilds };
}

let isBroadcastInProgress = false;

async function broadcastUpdateAnnouncement(force = false) {
    if (isBroadcastInProgress) {
        console.warn('[Anti-Spam] Đang có tiến trình phát sóng thông báo đang chạy -> Chặn phát trùng lặp.');
        return { sentCount: 0, failedCount: 0, version: CURRENT_UPDATE_VERSION, message: 'Broadcast already running' };
    }
    isBroadcastInProgress = true;
    try {
        return await doBroadcastUpdate(force);
    } finally {
        isBroadcastInProgress = false;
    }
}

async function doBroadcastUpdate(force = false) {
    if (!config.announcedUpdateGuilds) config.announcedUpdateGuilds = {};
    if (!config.announcedUpdateGuilds[CURRENT_UPDATE_VERSION]) config.announcedUpdateGuilds[CURRENT_UPDATE_VERSION] = [];

    const announcedHistory = readAnnouncedUpdates();
    if (!announcedHistory[CURRENT_UPDATE_VERSION]) {
        announcedHistory[CURRENT_UPDATE_VERSION] = {
            primarySent: false,
            primaryMessageId: null,
            primarySentAt: null,
            guilds: []
        };
    }
    const verRecord = announcedHistory[CURRENT_UPDATE_VERSION];

    const payload = buildComponentsV2Announcement();
    let sentCount = 0;
    let failedCount = 0;

    // 1. Kênh chính cố định: 1527814721053655092 (Chống spam / chống gửi lặp tuyệt đối)
    try {
        const homeGuild = client.guilds.cache.get(HOME_GUILD_ID);
        const homeSettings = homeGuild && getGuildConfig(homeGuild.id);
        const primaryChannel = homeSettings?.notificationChannelId
            ? await notificationChannel(homeGuild, homeSettings)
            : await client.channels.fetch(PRIMARY_UPDATE_CHANNEL_ID).catch(() => null);
        if (primaryChannel && primaryChannel.isTextBased?.()) {
            let alreadySent = false;

            // Kiểm tra thực tế xem thông báo phiên bản này đã tồn tại trong kênh Discord hay chưa
            if (!force) {
                try {
                    const recentMessages = await primaryChannel.messages.fetch({ limit: 10 }).catch(() => null);
                    if (recentMessages) {
                        const hasRecent = recentMessages.some(m => {
                            if (m.author.id !== client.user?.id) return false;
                            const text = m.content || JSON.stringify(m.components || []);
                            return text.includes(CURRENT_UPDATE_VERSION);
                        });
                        if (hasRecent) {
                            console.log(`[Anti-Spam] Phát hiện thông báo ${CURRENT_UPDATE_VERSION} đã tồn tại trong kênh chính -> Bỏ qua không gửi lại.`);
                            alreadySent = true;
                            verRecord.primarySent = true;
                        }
                    }
                } catch (e) {
                    console.error('[Update] Lỗi đọc tin nhắn gần nhất:', e?.message);
                }
            }

            if (!alreadySent || force) {
                console.log(`[Update] Đang gửi thông báo ${CURRENT_UPDATE_VERSION} vào kênh chính ${PRIMARY_UPDATE_CHANNEL_ID}...`);
                const sentMsg = await primaryChannel.send(payload).catch(e => {
                    console.error('[Update] Lỗi gửi kênh chính:', e.message, e.stack);
                    return null;
                });
                if (sentMsg) {
                    sentCount++;
                    verRecord.primarySent = true;
                    verRecord.primaryMessageId = sentMsg.id;
                    verRecord.primarySentAt = new Date().toISOString();
                    console.log(`[Update] ĐÃ GỬI THÀNH CÔNG THÔNG BÁO ${CURRENT_UPDATE_VERSION} VÀO KÊNH CHÍNH (msgId: ${sentMsg.id})`);
                    if (sentMsg.crosspost) {
                        await sentMsg.crosspost().catch(e => console.error('[Update] Lỗi crosspost:', e?.message));
                    }
                } else {
                    console.error('[Update] primaryChannel.send trả về null!');
                }
            }
        }
    } catch (e) {
        console.error('[Update] Ngoại lệ kênh chính:', e.message);
    }

    // 2. Tự nhận diện kênh ở các server khác và thông báo liên server (chống trùng lặp tuyệt đối)
    for (const guild of client.guilds.cache.values()) {
        if (guild.id === HOME_GUILD_ID) continue; // Đã gửi qua kênh chính của server hỗ trợ

        // Chống lặp tin: kiểm tra cả trong config lẫn file lịch sử
        if (!force) {
            if (verRecord.guilds.includes(guild.id) || config.announcedUpdateGuilds[CURRENT_UPDATE_VERSION].includes(guild.id)) {
                continue;
            }
        }

        try {
            const gConfig = getGuildConfig(guild.id);
            let targetChannel = null;

            targetChannel = await notificationChannel(guild, gConfig);
            if (!gConfig.notificationChannelId && !gConfig.systemChannelId) {
                targetChannel = guild.channels.cache.find(c =>
                    c.isTextBased() && !c.isThread() &&
                    /^(update|updates|thong-bao|thông-báo|announcement|announcements|news|bot-update|changelog)$/i.test(c.name) && canSendToChannel(c, guild));
            }

            // BẢO VỆ CHỐNG SPAM CỘNG ĐỒNG:
            // Tuyệt đối KHÔNG gửi vào kênh chat chung/bừa bãi nếu server không có kênh update chuyên dụng hoặc system channel.
            // Điều này đảm bảo 100% không làm phiền thành viên và không gây khó chịu cho các Owner cộng đồng.
            if (!targetChannel) {
                console.log(`[Anti-Spam] Bỏ qua ${guild.name}: Máy chủ không có kênh update chuyên dụng và chưa cài đặt kênh qua /setupsystem.`);
                continue;
            }

            if (targetChannel && canSendToChannel(targetChannel, guild)) {
                await targetChannel.send(payload);
                if (!verRecord.guilds.includes(guild.id)) verRecord.guilds.push(guild.id);
                if (!config.announcedUpdateGuilds[CURRENT_UPDATE_VERSION].includes(guild.id)) {
                    config.announcedUpdateGuilds[CURRENT_UPDATE_VERSION].push(guild.id);
                }
                sentCount++;
                console.log(`[Update] Đã thông báo liên server tới: ${guild.name} -> #${targetChannel.name}`);
            } else {
                failedCount++;
            }
        } catch (err) {
            console.error(`[Update] Lỗi gửi liên server tới ${guild.name}:`, err.message);
            failedCount++;
        }
    }

    config.lastAnnouncedUpdateVersion = CURRENT_UPDATE_VERSION;
    saveConfig();
    saveAnnouncedUpdates(announcedHistory);

    return { sentCount, failedCount, version: CURRENT_UPDATE_VERSION };
}

// ⭐ HỆ THỐNG LEVEL CHAT THEO SERVER
// =====================================================================
function getLevelFromExp(totalExp) {
    let exp = totalExp, level = 0;
    while (exp >= getExpForLevel(level + 1)) { exp -= getExpForLevel(level + 1); level++; }
    return level;
}
function getExpForLevel(level) { return Math.floor(level * 100 * Math.pow(1.5, level - 1)); }
function getCurrentLevelExp(totalExp) {
    let exp = totalExp, level = 0;
    while (exp >= getExpForLevel(level + 1)) { exp -= getExpForLevel(level + 1); level++; }
    return { level, currentExp: Math.floor(exp), neededExp: getExpForLevel(level + 1) };
}
function buildLevelBar(current, needed, length = 12) {
    return customProgressBar(current, needed, length);
}
// =====================================================================

const AUDIO_EFFECTS = {
    none:      { label: 'Tắt',            af: null },
    // Filter bass đơn giản, tương thích cả FFmpeg cũ trên host. Tránh
    // alimiter latency=1 vì một số bản build làm tiến trình HLS thoát -11
    // khi đổi hiệu ứng giữa chừng; volume chừa headroom cho nút âm lượng.
    bassboost: { label: 'Bassboost',      af: 'bass=g=6:f=110:w=0.6,volume=0.92' },
    nightcore: { label: 'Nightcore',      af: 'aresample=48000,asetrate=48000*1.25,aresample=48000,atempo=1.0' },
    lofi:      { label: 'Chill (Lofi)',   af: 'atempo=0.9,bass=g=5,treble=g=-3,aresample=48000' },
    vaporwave: { label: 'Vaporwave',      af: 'aresample=48000,asetrate=48000*0.85,aresample=48000,atempo=1.0' },
    eightd:    { label: '8D Audio',       af: 'apulsator=hz=0.09' },
    soft:      { label: 'Soft / Warm',    af: 'treble=g=-4,bass=g=4,alimiter=limit=0.8:attack=5:release=80:level=0:latency=1' },
    tremolo:   { label: 'Tremolo',        af: 'tremolo=f=5:d=0.7' },
    sped:      { label: 'Sped 1.5x',      af: 'atempo=1.5' }
};

// Đường dẫn ffmpeg (đã trỏ FFMPEG_PATH vào ffmpeg-static ở phần TTS phía trên).
function getFfmpegPath() {
    return process.env.FFMPEG_PATH || 'ffmpeg';
}

// Tạo tiến trình ffmpeg đọc audio từ 1 stream đầu vào (stdout của yt-dlp), rồi:
//   • Nguồn section đã được yt-dlp tua; nguồn pipe đầy đủ dùng pipeSeekSec để bỏ phần đầu.
//   • Áp bộ lọc hiệu ứng `effectKey` (nếu khác 'none')
//   • Xuất PCM s16le 48kHz stereo ra stdout để @discordjs/voice phát (StreamType.Raw)
// Trả về tiến trình ffmpeg (có .stdout là luồng PCM). Ném lỗi nếu spawn thất bại.
function spawnFfmpegAudio(inputStream, { pipeSeekSec = 0, effectKey = 'none' } = {}) {
    const args = [];
    args.push('-threads', '1', '-filter_threads', '1', '-i', 'pipe:0');
    // stdin không seek được: cắt phần đầu trong filtergraph, TRƯỚC bộ lọc đổi tốc độ.
    // -ss output cắt sau hiệu ứng nên sẽ lệch mốc với Nightcore/Sped. Chuẩn hoá timestamp
    // đầu vào và phần được giữ về 0; nguồn section không cắt thêm một lần.
    const sourceSeekSec = Math.max(0, Math.floor(Number(pipeSeekSec) || 0));
    const filters = sourceSeekSec > 0
        ? ['asetpts=PTS-STARTPTS', `atrim=start=${sourceSeekSec}`, 'asetpts=PTS-STARTPTS']
        : [];
    const effect = AUDIO_EFFECTS[effectKey];
    if (effect && effect.af) filters.push(effect.af);
    if (filters.length) args.push('-af', filters.join(','));
    args.push(
        '-f', 's16le',        // PCM 16-bit little-endian
        '-ar', '48000',       // 48kHz — chuẩn của Discord voice
        '-ac', '2',           // stereo
        '-threads', '2',
        '-loglevel', 'error',
        'pipe:1'
    );
    const ffmpegPath = getFfmpegPath();
    if (ffmpegPath !== 'ffmpeg' && !fs.existsSync(ffmpegPath)) {
        console.warn('⚠️ [Music] ffmpeg chưa sẵn sàng — đang tải ngầm, bỏ qua hiệu ứng lần này.');
        return null;
    }
    try {
        const ff = spawn(ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false });
        inputStream.pipe(ff.stdin);
        inputStream.on('error', () => { try { ff.stdin.destroy(); } catch { /* bỏ qua */ } });
        ff.stdin.on('error', () => { /* EPIPE khi ffmpeg thoát trước — bỏ qua an toàn */ });
        return ff;
    } catch (e) {
        console.error('❌ [Music] Không thể spawn ffmpeg:', e.message);
        return null;
    }
}

// Lấy URL audio có hạn trong RAM để đổi bộ lọc mà không gọi lại trình tải section.
// Credential chỉ truyền cho yt-dlp tại máy host, không lưu trong track hoặc log.
const effectMediaResolver = createMediaResolver({
    extract: (url, { signal }) => extractMusicMetadata(validateMusicUrl(url), {
        // Cookie/PO của YouTube không tham gia extraction SoundCloud.
        ...(YT_URL_REGEX.test(url) ? getYtCommonOpts() : { ignoreConfig: true, forceIpv4: true, noWarnings: true }),
        dumpSingleJson: true, skipDownload: true, noPlaylist: true,
        format: 'bestaudio[ext=webm]/bestaudio[ext=ogg]/bestaudio/best',
        socketTimeout: 6, retries: 0, extractorRetries: 1
    }, { timeout: 8000, signal, maxBuffer: 4 << 20 })
});

function commitPreparedMusicEffect({ guildId, mq, track, effectKey, candidate, positionSec, capturedGeneration }) {
    if (musicQueues.get(guildId) !== mq || mq.current !== track || mq.playGeneration !== capturedGeneration) return false;
    if (candidate.resource.ended || candidate.resource.audioPlayer) throw new Error('Resource âm thanh mới không còn sẵn sàng.');
    if (candidate.liveSession && mq.liveEffectSession === candidate.liveSession) {
        const oldCandidate = mq.currentEffectCandidate;
        const paused = [voiceLib.AudioPlayerStatus.Paused, voiceLib.AudioPlayerStatus.AutoPaused].includes(mq.player.state.status);
        candidate.resource.volume?.setVolume(mq.volume ?? 1);
        mq.clearAudioDiagnostics?.();
        mq.currentResource = candidate.resource;
        mq.currentEffectCandidate = candidate;
        mq.seekBase = Math.max(positionSec, candidate.sourcePosition || 0);
        mq.effect = effectKey;
        mq.player.play(candidate.resource);
        if (paused) mq.player.pause(true);
        oldCandidate?.dispose();
        candidate.completion.then(result => {
            if (result.code !== 0 && mq.currentResource === candidate.resource) mq.onPlaybackFailure?.(result.errorText);
        });
        persistSession(guildId);
        refreshMusicPanel(mq).catch(() => null);
        console.log(`[MusicAudio] server=${guildId} effect=${effectKey} transport=live-pcm`);
        return true;
    }
    // Nguồn seek chậm không được kéo người nghe lùi lại nhiều giây khi bàn giao.
    if (getPlaybackSec(mq) - positionSec > 3) throw new Error('Nguồn audio mới chuẩn bị quá chậm.');
    candidate.resource.volume?.setVolume(mq.volume ?? 1);
    const paused = [voiceLib.AudioPlayerStatus.Paused, voiceLib.AudioPlayerStatus.AutoPaused].includes(mq.player.state.status);
    const genId = (mq.playGeneration = (mq.playGeneration || 0) + 1);
    mq.transitioning = true;
    killCurrentProcess(mq);
    mq.currentFfmpeg = candidate.ffmpeg || candidate.process;
    mq.currentPcmBuffer = candidate.pcmBuffer;
    mq.currentPcmChunker = candidate.pcmChunker;
    mq.disposeDirectAudio = candidate.dispose;
    mq.currentResource = candidate.resource;
    mq.seekBase = positionSec;
    mq.effect = effectKey;
    const active = () => musicQueues.get(guildId) === mq && mq.playGeneration === genId && mq.currentResource === candidate.resource;
    let failed = false;
    let endTimer;
    let readyTimer;
    const cleanup = () => {
        clearTimeout(readyTimer);
        mq.player.off(voiceLib.AudioPlayerStatus.Playing, onPlaying);
    };
    const clearEnd = () => { clearTimeout(endTimer); endTimer = null; };
    const fail = reason => {
        if (!active() || failed) return;
        failed = true;
        cleanup(); clearEnd(); mq.transitioning = false;
        handlePlaybackFailure(guildId, mq, track, reason || 'Luồng âm thanh gặp lỗi sau khi đổi hiệu ứng.');
    };
    const onPlaying = (_oldState, state) => {
        if (!active() || state?.resource !== candidate.resource) return;
        cleanup(); mq.transitioning = false; mq.consecutiveFailures = 0;
        if (paused) mq.player.pause(true);
    };
    mq.clearPlaybackTransition = cleanup;
    mq.clearPlaybackEnd = clearEnd;
    mq.onPlaybackFailure = fail;
    mq.onPlaybackEnd = () => {
        if (!active() || failed || endTimer) return;
        endTimer = setTimeout(() => fail('Nguồn âm thanh không kết thúc đúng hạn.'), 2000);
        endTimer.unref?.();
        candidate.completion.then(result => {
            if (!active() || failed) return;
            clearEnd();
            if (result.code !== 0) return fail(result.errorText);
            failed = true;
            playNextTrack(guildId).catch(error => console.error('[Music] Không chuyển được bài:', error?.message));
        });
    };
    candidate.completion.then(result => { if (result.code !== 0) fail(result.errorText); });
    mq.player.on(voiceLib.AudioPlayerStatus.Playing, onPlaying);
    readyTimer = setTimeout(() => fail('Player chưa nhận được audio sau khi đổi hiệu ứng.'), 3000);
    readyTimer.unref?.();
    mq.clearAudioDiagnostics = monitorMusicResource(candidate.resource, {
        player: mq.player, active: () => active() && mq.player.state.status === voiceLib.AudioPlayerStatus.Playing,
        report: stats => console.warn(`[MusicAudio] server=${guildId} effect=${effectKey} transport=${candidate.transport || 'direct'} underruns=${stats.underruns} lateReads=${stats.lateReads} maxGapMs=${stats.maxGapMs}`)
    });
    mq.player.play(candidate.resource);
    if (paused) mq.player.pause(true);
    persistSession(guildId);
    console.log(`[MusicAudio] server=${guildId} effect=${effectKey} transport=${candidate.transport || 'direct'} seek=${positionSec}`);
    refreshMusicPanel(mq).catch(() => null);
    startProgressUpdater(guildId);
    return true;
}

const musicEffectTransitions = createEffectTransitionController({
    getCurrent: guildId => musicQueues.get(guildId),
    getPosition: getPlaybackSec,
    resolveMedia: (track, { signal, mq }) => {
        if (mq?.liveEffectSession) return { liveSession: mq.liveEffectSession };
        // Chỉ dùng resolver cũ cho phiên legacy chưa có decoder PCM.
        const cacheKey = getMusicSourceCacheKey();
        return effectMediaResolver.resolve(track.url, { signal, cacheKey });
    },
    createCandidate: (media, { mq, effectKey, positionSec, signal }) => media?.liveSession
        ? Object.assign(media.liveSession.createCandidate(effectKey, { signal, volume: mq.volume }), { liveSession: media.liveSession })
        : createDirectAudioCandidate({
            media, seekSec: positionSec, effectFilter: AUDIO_EFFECTS[effectKey]?.af || '',
            ffmpegPath: getFfmpegPath(), spawn,
            createAudioResource: voiceLib.createAudioResource, StreamType: voiceLib.StreamType,
            StartupAudioBuffer, PcmFrameChunker, signal
        }),
    commit: commitPreparedMusicEffect,
    notify: ({ guildId, mq, track, reason }) => {
        effectMediaResolver.invalidate(track.url, {
            cacheKey: getMusicSourceCacheKey()
        });
        console.warn(`[Music] Giữ audio cũ khi chuẩn bị hiệu ứng server=${guildId} reason=${reason}`);
        mq.textChannel?.send(buildMusicNoticePayload('Chưa đổi được hiệu ứng',
            'Nguồn audio mới chưa sẵn sàng. Mimi giữ nguyên bài và hiệu ứng đang nghe; bạn có thể thử lại.', 0xF1C40F)).catch(() => null);
    },
    timeoutMs: 10000
});

function changeMusicEffect(guildId, effectKey, options = {}) {
    const mq = musicQueues.get(guildId);
    if (!mq || !mq.current || !AUDIO_EFFECTS[effectKey]) return Promise.resolve({ applied: false });
    mq.cancelEffectPreparation = () => musicEffectTransitions.cancel(guildId);
    const soundcloudTrack = mq.current.source === 'SoundCloud'
        || /(?:^|\.)soundcloud\.com\//i.test(String(mq.current.url || ''));
    return musicEffectTransitions.change(guildId, effectKey, {
        ...options,
        timeoutMs: soundcloudTrack ? 30000 : 10000
    });
}

// Chuyển chuỗi thời gian người dùng nhập thành số giây. Chấp nhận nhiều định dạng:
//   "90" -> 90 | "1:30" -> 90 | "1:02:03" -> 3723 | "1m30s" -> 90 | "45s" -> 45 | "2m" -> 120
// Trả về số giây (>=0) hoặc null nếu không phân tích được.
function parseTimeToSeconds(input) {
    if (input == null) return null;
    const s = String(input).trim().toLowerCase();
    if (!s) return null;
    // Dạng hh:mm:ss / mm:ss
    if (s.includes(':')) {
        const parts = s.split(':').map(p => p.trim());
        if (parts.some(p => p === '' || !/^\d+$/.test(p))) return null;
        const nums = parts.map(Number);
        let sec = 0;
        for (const n of nums) sec = sec * 60 + n;
        return sec;
    }
    // Dạng 1m30s / 2m / 45s / 90
    const m = s.match(/^(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?$/);
    if (m && (m[1] || m[2])) {
        return (parseInt(m[1] || '0', 10) * 60) + parseInt(m[2] || '0', 10);
    }
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    return null;
}

function buildMusicPayload(mq) {
    return normalizePayload(buildMusicDashboard({
        track: mq.current,
        elapsed: getPlaybackSec(mq),
        paused: mq.player.state.status === voiceLib.AudioPlayerStatus.Paused,
        volume: mq.volume, loop: mq.loop, autoplay: mq.autoplay, stay247: mq.stay247,
        effect: mq.effect, effects: AUDIO_EFFECTS, queue: mq.queue || []
    }));
}

function buildMusicNoticeContainer(title, body, accent = 0x5865F2) {
    const embed = new EmbedBuilder().setColor(accent).setTitle(title.substring(0, 250));
    if (body) embed.setDescription(body.substring(0, 4096));
    return embed;
}

function buildMusicNoticePayload(title, body, accent = 0x5865F2) {
    return normalizePayload({ embeds: [buildMusicNoticeContainer(title, body, accent)], components: [] });
}
// Thông báo nhạc dạng ẩn (chỉ người bấm thấy)
function buildMusicNoticeEphemeral(title, body, accent = 0x5865F2) {
    return normalizePayload({ embeds: [buildMusicNoticeContainer(title, body, accent)], flags: MessageFlags.Ephemeral });
}

// ⏹️ Thông báo "Dừng & Thoát" — Components V2 đẹp mắt, thay thế panel điều khiển khi người dùng
// bấm nút Dừng. Hiển thị ảnh bìa bài cuối (nếu có), người ra lệnh dừng, và gợi ý mở lại.
function buildMusicStopPayload(lastTrack, byUser) {
    const container = new ContainerBuilder().setAccentColor(0xED4245);

    const header =
        `## Đã dừng phát nhạc\n` +
        `-# Cảm ơn bạn đã nghe nhạc cùng MimiBot`;

    // Có ảnh bìa bài cuối -> dựng dạng Section kèm thumbnail cho đẹp; không thì text thường
    if (lastTrack && lastTrack.thumbnail) {
        container.addSectionComponents(
            new SectionBuilder()
                .addTextDisplayComponents(new TextDisplayBuilder().setContent(header))
                .setThumbnailAccessory(new ThumbnailBuilder().setURL(lastTrack.thumbnail || MUSIC_FALLBACK_THUMB))
        );
    } else {
        container.addTextDisplayComponents(new TextDisplayBuilder().setContent(header));
    }

    container.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true));

    const bodyLines = ['Bot đã **rời kênh thoại** và **xóa toàn bộ hàng đợi**.'];
    if (lastTrack && lastTrack.title) {
        bodyLines.push(`> **Bài cuối cùng** [${lastTrack.title}](${lastTrack.url})`);
    }
    if (byUser) bodyLines.push(`> **Người dừng** ${byUser}`);
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(bodyLines.join('\n')));

    container
        .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
        .addTextDisplayComponents(new TextDisplayBuilder().setContent('-# Mở lại bất cứ lúc nào với `/play` hoặc `miplay`'));

    return { components: [container], flags: MessageFlags.IsComponentsV2 };
}
// -----------------------------------------------------------------
// 🔄 CHUYỂN EMBED SANG COMPONENTS V2
// Nhận 1 EmbedBuilder đã dựng sẵn và tự chuyển toàn bộ dữ liệu (title, description, fields,
// thumbnail, image, footer, timestamp) thành 1 ContainerBuilder V2 tương đương. NHỜ ĐÓ toàn bộ
// code dựng embed cũ được GIỮ NGUYÊN, mỗi nơi gọi chỉ cần đổi { embeds:[embed] } -> embedToV2Payload(embed).
// opts: { components: [...ActionRow], ephemeral, allowedMentions, files, extraFlags }
// -----------------------------------------------------------------
function embedToV2Payload(embed, opts = {}) {
    const { extraFlags = 0, ...options } = opts;
    return normalizePayload({ ...options, embeds: [embed], flags: extraFlags | (opts.ephemeral ? MessageFlags.Ephemeral : 0) });
}

// 🔒 Thông báo TỪ CHỐI thao tác (panel ownership / sai kênh...) — Components V2 + markdown, luôn ẩn.
function buildOwnershipRejectPayload(title, body) {
    const container = new ContainerBuilder()
        .setAccentColor(0xE74C3C)
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(`## ${title}`))
        .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true))
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(body));
    return { components: [container], flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral };
}

// Danh sách hàng đợi dạng markdown xuống dòng có đánh số (1. 2. 3.) cho dễ nhìn.
function buildQueueListText(mq, limit = 10) {
    if (!mq.queue || mq.queue.length === 0) return '> Hàng đợi hiện đang trống.';
    const lines = mq.queue.slice(0, limit).map((t, i) => `${i + 1}. **${t.title}** \`${formatDuration(t.duration)}\``);
    let text = lines.join('\n');
    if (mq.queue.length > limit) text += `\n-# ...và ${mq.queue.length - limit} bài khác`;
    return text;
}

// Khóa nhận dạng 1 bài trong hàng đợi, cắt ngắn để value của select menu không vượt 100 ký tự.
function queueTrackKey(track) {
    return String(track?.url || '').slice(0, 90);
}

// Menu chọn 1 bài để xoá khỏi hàng đợi (tối đa 25 bài do giới hạn của Discord Select Menu).
// Dùng chung cho /queue và nút "📜 Hàng đợi". Trả về [] nếu hàng đợi trống (không có gì để xoá).
function buildQueueRemoveRow(mq) {
    if (!mq.queue || mq.queue.length === 0) return [];
    // value = "<vị trí lúc render>|<url rút gọn>": hàng đợi có thể dịch chuyển (chuyển bài, lặp, người
    // khác thêm/xoá) giữa lúc hiện menu và lúc chọn, nên handler đối chiếu url để xoá ĐÚNG bài. Vẫn giữ
    // vị trí ở đầu để value luôn duy nhất (Discord không cho 2 option trùng value khi hàng đợi có bài lặp).
    const options = mq.queue.slice(0, 25).map((t, i) =>
        new StringSelectMenuOptionBuilder()
            .setLabel(`🗑️ ${i + 1}. ${t.title}`.slice(0, 100))
            .setDescription(formatDuration(t.duration))
            .setValue(`${i}|${queueTrackKey(t)}`)
    );
    const selectMenu = new StringSelectMenuBuilder()
        .setCustomId('music_queue_remove_select')
        .setPlaceholder('🗑️ Chọn 1 bài để xoá khỏi hàng đợi...')
        .addOptions(options);
    return [new ActionRowBuilder().addComponents(selectMenu)];
}

// ❤️ Payload danh sách bài YÊU THÍCH của 1 user (ephemeral). Kèm select menu để chọn 1 bài phát ngay.
// favorites = mảng track { title, url, duration, thumbnail }. Trả về payload đầy đủ cho reply/editReply.
function libraryTrackKey(track) {
    return 't:' + crypto.createHash('sha256').update(String(track?.url || '')).digest('hex').slice(0, 24);
}

function buildFavoritesPayload(favorites) {
    if (!favorites || favorites.length === 0) {
        return normalizePayload({
            embeds: [buildMusicNoticeContainer(
                'Album Yêu thích trống',
                'Bạn chưa lưu bài nào. Bấm nút **❤ Yêu thích** ở panel nhạc để thêm bài đang phát vào album của bạn.',
                0x99AAB5
            )], flags: MessageFlags.Ephemeral
        });
    }
    const lines = favorites.slice(0, 15).map((t, i) => `${i + 1}. **${t.title}** \`${formatDuration(t.duration)}\``);
    let body = lines.join('\n');
    if (favorites.length > 15) body += `\n-# ...và ${favorites.length - 15} bài khác`;
    const container = buildMusicNoticeContainer(
        `Album Yêu thích (${favorites.length} bài)`,
        body + '\n\n-# Chọn 1 bài bên dưới để phát ngay (bạn phải đang ở trong kênh thoại).',
        0xED4245
    );
    const options = favorites.slice(0, 25).map((t, i) =>
        new StringSelectMenuOptionBuilder()
            .setLabel(`💖 ${i + 1}. ${t.title}`.slice(0, 100))
            .setDescription(formatDuration(t.duration))
            .setValue(libraryTrackKey(t))
    );
    const row = new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
            .setCustomId('music_fav_play_select')
            .setPlaceholder('▶ Chọn 1 bài yêu thích để phát...')
            .addOptions(options)
    );
    return normalizePayload({ embeds: [container], components: [row], flags: MessageFlags.Ephemeral });
}

// 🎚️ Payload chọn HIỆU ỨNG âm thanh (8 hiệu ứng + Tắt). currentKey = hiệu ứng đang áp để đánh dấu.
function buildEffectsPayload(currentKey = 'none') {
    const cur = AUDIO_EFFECTS[currentKey] ? currentKey : 'none';
    const container = buildMusicNoticeContainer(
        'Chọn hiệu ứng âm thanh',
        `Hiệu ứng hiện tại: **${AUDIO_EFFECTS[cur].label}**.\n-# Hiệu ứng áp dụng cho **toàn bộ kênh thoại**. Mimi nạp lại âm thanh từ vị trí đang nghe; bản mix dài có thể cần thêm thời gian.`,
        0x9B59B6
    );
    const options = Object.entries(AUDIO_EFFECTS).map(([key, ef]) =>
        new StringSelectMenuOptionBuilder()
            .setLabel(`${key === 'none' ? '⏹️' : '🎛️'} ${ef.label}`)
            .setValue(key)
            .setDefault(key === cur)
    );
    const row = new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
            .setCustomId('music_effect_select')
            .setPlaceholder('🎚️ Chọn hiệu ứng âm thanh...')
            .addOptions(options)
    );
    return normalizePayload({ embeds: [container], components: [row], flags: MessageFlags.Ephemeral });
}

// 📁 Payload danh sách TẤT CẢ album của 1 user (tên + số bài). ephemeral=true -> kèm cờ Ephemeral.
function buildAlbumListContainer(albumNames, getCount) {
    if (!albumNames || albumNames.length === 0) {
        return buildMusicNoticeContainer(
            'Bạn chưa có album nào',
            'Tạo album đầu tiên bằng `/album tao tên:<tên album>`, rồi dùng `/album them` khi đang nghe bài bạn thích.',
            0x99AAB5
        );
    }
    const lines = albumNames.slice(0, 25).map((n, i) => `${i + 1}. **${n}** \`${getCount(n)} bài\``);
    return buildMusicNoticeContainer(
        `Album của bạn (${albumNames.length})`,
        lines.join('\n') + '\n\n-# Xem chi tiết: `/album xem tên:<tên>` — Phát: `/album phat tên:<tên>`',
        0x5865F2
    );
}

// Khoá ngắn đại diện tên album trong customId: tên tiếng Việt sau khi mã hóa URL có thể dài
// hơn giới hạn 100 ký tự của customId, nên nhúng hash rồi tra ngược tên ở handler.
function albumKey(name) {
    return crypto.createHash('sha1').update(String(name ?? ''), 'utf8').digest('hex').slice(0, 12);
}

// 📁 Payload CHI TIẾT 1 album (danh sách bài + select menu phát 1 bài). tracks = mảng track.
function buildAlbumDetailPayload(name, tracks) {
    const list = tracks || [];
    if (list.length === 0) {
        return normalizePayload({
            embeds: [buildMusicNoticeContainer(`Album "${name}" đang trống`, 'Thêm bài vào bằng `/album them tên:' + name + '` khi đang nghe một bài.', 0x99AAB5)], flags: MessageFlags.Ephemeral
        });
    }
    const lines = list.slice(0, 15).map((t, i) => `${i + 1}. **${t.title}** \`${formatDuration(t.duration)}\``);
    let body = lines.join('\n');
    if (list.length > 15) body += `\n-# ...và ${list.length - 15} bài khác`;
    const container = buildMusicNoticeContainer(
        `Album "${name}" (${list.length} bài)`,
        body + '\n\n-# Chọn 1 bài để phát ngay, hoặc dùng `/album phat` để phát cả album.',
        0x5865F2
    );
    const options = list.slice(0, 25).map((t, i) =>
        new StringSelectMenuOptionBuilder()
            .setLabel(`▶️ ${i + 1}. ${t.title}`.slice(0, 100))
            .setDescription(formatDuration(t.duration))
            .setValue(libraryTrackKey(t))
    );
    // customId nhúng khoá hash của tên album để handler biết phát từ album nào.
    const row = new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder()
            .setCustomId(`music_album_play_select:${albumKey(name)}`)
            .setPlaceholder('▶ Chọn 1 bài trong album để phát...')
            .addOptions(options)
    );
    return normalizePayload({ embeds: [container], components: [row], flags: MessageFlags.Ephemeral });
}

// 🔴 THANH TIẾN TRÌNH LIVE: cập nhật tin "Đang phát" định kỳ để phút:giây và thanh tiến trình
// nhảy theo thời gian thực. CHÚ Ý rate limit của Discord: chỉnh sửa 1 tin nhắn quá dày sẽ bị
// giới hạn -> đặt nhịp 7 giây (đủ mượt mà an toàn). Tự dừng khi bài kết thúc / skip / stop.
function stopProgressUpdater(mq) {
    if (mq?.progressTimer) {
        clearInterval(mq.progressTimer);
        mq.progressTimer = null;
    }
}
function startProgressUpdater(guildId) {
    const mq = musicQueues.get(guildId);
    if (!mq) return;
    stopProgressUpdater(mq);
    mq.progressTimer = setInterval(() => {
        const status = mq.player.state.status;
        if (musicQueues.get(guildId) !== mq || !mq.current ||
            (status !== voiceLib.AudioPlayerStatus.Playing && status !== voiceLib.AudioPlayerStatus.Paused)) {
            stopProgressUpdater(mq);
            return;
        }
        if (!mq.progressEditing) writeMusicPanel(guildId).catch(() => null);
    }, 7000);
    mq.progressTimer.unref?.();
}

// Dừng tiến trình yt-dlp con hiện tại (nếu có) để tránh rò rỉ tiến trình khi skip/stop/rời kênh
function killCurrentProcess(mq) {
    mq.youtubeRequestController?.abort();
    mq.youtubeRequestController = null;
    mq.cancelEffectPreparation?.();
    mq.cancelEffectPreparation = null;
    mq.liveEffectSession?.dispose();
    mq.liveEffectSession = null;
    mq.currentEffectCandidate = null;
    mq.disposeDirectAudio?.();
    mq.disposeDirectAudio = null;
    mq.clearAudioDiagnostics?.();
    mq.clearAudioDiagnostics = null;
    mq.clearPlaybackTransition?.();
    mq.clearPlaybackEnd?.();
    mq.onPlaybackFailure = null;
    mq.onPlaybackEnd = null;
    // Xoá con trỏ trước khi kill: lỗi tới từ stream đang huỷ phải được nhận diện là lỗi cũ.
    mq.currentResource = null;
    if (mq?.currentProcess && !mq.currentProcess.killed) {
        try { mq.currentProcess.kill('SIGKILL'); } catch { /* đã thoát rồi thì bỏ qua */ }
    }
    mq.currentProcess = null;
    // Kill tiến trình ffmpeg (nếu bài đang phát qua đường seek/hiệu ứng)
    if (mq?.currentFfmpeg && !mq.currentFfmpeg.killed) {
        try { mq.currentFfmpeg.kill('SIGKILL'); } catch { /* đã thoát rồi thì bỏ qua */ }
    }
    mq.currentFfmpeg = null;
    if (mq.currentPcmBuffer) {
        mq.currentPcmBuffer.destroy();
        mq.currentPcmBuffer = null;
    }
    if (mq.currentPcmChunker) {
        mq.currentPcmChunker.destroy();
        mq.currentPcmChunker = null;
    }
    // Hủy bộ đệm nguồn của bài cũ (nếu có) để giải phóng bộ nhớ ngay
    if (mq?.currentBuffer) {
        try { mq.currentBuffer.destroy(); } catch { /* đã hủy rồi thì bỏ qua */ }
        mq.currentBuffer = null;
    }
    // Bỏ resource của bài cũ: getPlaybackSec đọc playbackDuration của nó, nếu giữ lại thì
    // persistSession lúc chuyển bài sẽ ghi vị trí của BÀI TRƯỚC cho bài mới (khôi phục phiên tua sai).
    mq.currentResource = null;
    // Dừng cập nhật thanh tiến trình LIVE của bài cũ (playNextTrack sẽ mở lại cho bài mới)
    stopProgressUpdater(mq);
}

// -----------------------------------------------------------------
// 💾 SESSION-RESTORE — lưu/khôi phục phiên phát khi bot khởi động lại
// -----------------------------------------------------------------
// 🎧 Kiểm tra quyền điều khiển nhạc của 1 thành viên với 1 server.
// Quy tắc:
//   • Nếu server CÓ đặt DJ role: chỉ DJ + người có quyền ManageGuild/Administrator + owner panel được điều khiển.
//   • Nếu server KHÔNG đặt DJ role: giữ logic cũ — chỉ owner panel (người mở) điều khiển.
// Trả về true nếu được phép. mq có thể null (chưa phát) -> chỉ xét DJ/admin.
function canControlMusic(guildId, member, mq) {
    if (!member) return false;
    // Admin / quản lý server luôn có quyền
    if (member.permissions?.has(PermissionFlagsBits.ManageGuild) || member.permissions?.has(PermissionFlagsBits.Administrator)) return true;
    const cfg = musicStore.getGuildConfig(guildId);
    if (cfg.djRoleId) {
        // Có DJ role: cần mang role đó (hoặc là owner panel)
        if (member.roles?.cache?.has(cfg.djRoleId)) return true;
        if (mq && mq.ownerId && member.id === mq.ownerId) return true;
        return false;
    }
    // Không có DJ role: chỉ owner panel (giữ nguyên hành vi cũ)
    if (mq && mq.ownerId) return member.id === mq.ownerId;
    return true;
}

// Đếm số người nghe THẬT (không tính bot) trong kênh thoại bot đang phát.
function countListeners(guild, mq) {
    const vc = guild.channels.cache.get(mq.voiceChannelId);
    if (!vc) return 0;
    return vc.members.filter(m => !m.user.bot).size;
}

// Tính số phiếu cần để vote-skip: quá bán số người nghe (làm tròn lên), tối thiểu 2.
// Chặn trên bằng chính số người nghe: người nghe DUY NHẤT chỉ cần 1 phiếu, nếu không sẽ
// không bao giờ gom đủ phiếu và bài không thể bỏ qua.
function requiredSkipVotes(listeners) {
    const need = Math.max(2, Math.ceil(listeners / 2));
    return Math.max(1, Math.min(listeners, need));
}

// Tính vị trí đang phát (giây) của server: giây đã tua + thời gian resource đã phát.
function getPlaybackSec(mq) {
    if (!mq) return 0;
    const played = mq.currentResource ? (mq.currentResource.playbackDuration || 0) / 1000 : 0;
    const speed = ({ nightcore: 1.25, lofi: 0.9, vaporwave: 0.85, sped: 1.5 })[mq.effect] || 1;
    return Math.max(0, Math.floor((mq.seekBase || 0) + played * speed));
}

// Ghi ảnh chụp phiên phát của 1 server xuống đĩa (gọi mỗi lần chuyển bài / thay đổi trạng thái).
// Chỉ lưu khi thực sự đang có bài phát để tránh khôi phục phiên rỗng.
function persistSession(guildId) {
    try {
        const mq = musicQueues.get(guildId);
        if (!mq || !mq.current || !mq.voiceChannelId) { musicStore.clearSession(guildId); return; }
        musicStore.saveSession(guildId, {
            voiceChannelId: mq.voiceChannelId,
            textChannelId: mq.textChannel?.id || null,
            current: MusicStore.normalizeTrack(mq.current),
            queue: (mq.queue || []).map(MusicStore.normalizeTrack).filter(Boolean),
            loop: mq.loop || 'off',
            volume: mq.volume ?? 1,
            positionSec: getPlaybackSec(mq),
            ownerId: mq.ownerId || null,
            autoplay: !!mq.autoplay,
            stay247: !!mq.stay247,
            effect: mq.effect || 'none'
        });
    } catch (e) {
        console.error(`⚠️ [Music] persistSession lỗi ở server ${guildId}:`, e.message);
    }
}

// Khôi phục các phiên phát đã lưu sau khi bot khởi động lại: vào lại kênh thoại,
// dựng lại hàng đợi và phát tiếp bài đang dở từ đúng vị trí (seek qua ffmpeg).
async function restoreMusicSessions() {
    const sessions = musicStore.getAllSessions();
    const guildIds = Object.keys(sessions || {});
    if (guildIds.length === 0) return;
    console.log(`🔄 [Music] Khôi phục ${guildIds.length} phiên phát đã lưu...`);
    for (const guildId of guildIds) {
        const s = sessions[guildId];
        try {
            const guild = client.guilds.cache.get(guildId);
            if (!guild || !s || !s.current || !s.voiceChannelId) { musicStore.clearSession(guildId); continue; }
            const voiceChannel = guild.channels.cache.get(s.voiceChannelId);
            if (!voiceChannel || !voiceChannel.isVoiceBased?.()) { musicStore.clearSession(guildId); continue; }

            // Nếu không bật chế độ 24/7 và trong kênh hiện tại không có người nghe -> xóa phiên cũ, không tự phát vào kênh trống
            const humanListeners = voiceChannel.members.filter(m => !m.user.bot).size;
            if (!s.stay247 && humanListeners === 0) {
                musicStore.clearSession(guildId);
                continue;
            }

            const textChannel = s.textChannelId ? guild.channels.cache.get(s.textChannelId) : null;
            const result = await getOrCreateMusicQueue(guild, voiceChannel, textChannel || voiceChannel);
            if (!result || result.error || !result.mq) { musicStore.clearSession(guildId); continue; }

            const mq = result.mq;
            mq.queue = (s.queue || []).map(MusicStore.normalizeTrack).filter(Boolean);
            mq.current = MusicStore.normalizeTrack(s.current);
            mq.loop = s.loop || 'off';
            mq.volume = typeof s.volume === 'number' ? s.volume : 1;
            mq.ownerId = s.ownerId || null;
            mq.autoplay = !!s.autoplay;
            mq.stay247 = !!s.stay247;
            mq.effect = s.effect || 'none';

            // Phát lại bài đang dở từ đúng vị trí đã lưu (tua qua ffmpeg).
            const playback = await playNextTrack(guildId, {
                replayCurrent: true,
                seekSec: Math.max(0, Math.floor(s.positionSec || 0)),
                effectKey: mq.effect
            });
            if (playback?.applied && mq.textChannel) {
                mq.textChannel.send(buildMusicNoticePayload(
                    'Khôi phục phiên phát',
                    `Bot vừa khởi động lại và **tiếp tục phát** từ chỗ đang dở.\n> ${mq.current?.title || 'bài đang phát'}`,
                    0x57F287
                )).catch(() => null);
            }
        } catch (e) {
            console.error(`⚠️ [Music] Khôi phục phiên ${guildId} lỗi:`, e.message);
            musicStore.clearSession(guildId);
        }
    }
}

// Phát bài tiếp theo trong hàng đợi (tự động gọi khi player Idle hoặc khi bắt đầu /play)
// opts:
// Đưa 1 track ĐÃ CÓ SẴN (favorites/album — không cần tìm kiếm) vào hàng đợi của server.
// Tự tạo kết nối nếu bot chưa ở kênh. Trả về { ok, error, queued } — queued=true nếu chỉ thêm
// vào hàng đợi (đang có bài phát), false nếu bắt đầu phát ngay.
async function enqueueKnownTrack(guild, voiceChannel, textChannel, track, requesterId) {
    if (!isMusicReady()) return { ok: false, error: '❌ Bot chưa được cài đủ thư viện nghe nhạc.' };
    const norm = MusicStore.normalizeTrack(track);
    if (!norm) return { ok: false, error: '❌ Bài hát không hợp lệ (thiếu link).' };
    const botPerms = voiceChannel.permissionsFor(guild.members.me);
    if (!botPerms?.has(PermissionFlagsBits.Connect) || !botPerms?.has(PermissionFlagsBits.Speak)) {
        return { ok: false, error: '❌ Bot không có quyền **Kết nối** hoặc **Nói** trong kênh thoại này.' };
    }
    const { mq, error } = await getOrCreateMusicQueue(guild, voiceChannel, textChannel);
    if (error) return { ok: false, error };
    if (!mq.ownerId) mq.ownerId = requesterId;
    const playable = { ...norm, requestedBy: 'Album cá nhân' };
    mq.queue.push(playable);
    // mq.starting: có lượt khác vừa quyết định phát ngay và đang chờ gửi tin nhắn -> chỉ xếp hàng đợi,
    // nếu không cả hai lượt cùng gọi playNextTrack và lượt sau ghi đè bài của lượt trước (mất hẳn 1 bài).
    if (mq.current || mq.starting) {
        persistSession(guild.id);
        return { ok: true, queued: true, position: mq.queue.length, title: norm.title };
    }
    mq.starting = true;
    const statusMsg = await textChannel.send(buildMusicNoticePayload('Đang tải bài hát', `**${norm.title}**...`)).catch(() => null);
    if (statusMsg) mq.nowPlayingMessage = statusMsg;
    await playNextTrack(guild.id);
    return { ok: true, queued: false, title: norm.title };
}

// Đưa TOÀN BỘ một album (mảng track) vào hàng đợi. Bài đầu phát ngay nếu bot đang rảnh,
// các bài còn lại xếp hàng đợi. Trả về { ok, error, count, playing } (playing=tên bài đang phát).
async function enqueueAlbum(guild, voiceChannel, textChannel, tracks, requesterId) {
    if (!isMusicReady()) return { ok: false, error: '❌ Bot chưa được cài đủ thư viện nghe nhạc.' };
    const list = (tracks || []).map(MusicStore.normalizeTrack).filter(Boolean);
    if (list.length === 0) return { ok: false, error: '❌ Album này đang trống, không có bài nào để phát.' };
    const botPerms = voiceChannel.permissionsFor(guild.members.me);
    if (!botPerms?.has(PermissionFlagsBits.Connect) || !botPerms?.has(PermissionFlagsBits.Speak)) {
        return { ok: false, error: '❌ Bot không có quyền **Kết nối** hoặc **Nói** trong kênh thoại này.' };
    }
    const { mq, error } = await getOrCreateMusicQueue(guild, voiceChannel, textChannel);
    if (error) return { ok: false, error };
    if (!mq.ownerId) mq.ownerId = requesterId;
    for (const t of list) mq.queue.push({ ...t, requestedBy: 'Album cá nhân' });
    if (mq.current || mq.starting) {
        persistSession(guild.id);
        return { ok: true, count: list.length, playing: null };
    }
    mq.starting = true;
    const first = list[0];
    const statusMsg = await textChannel.send(buildMusicNoticePayload('Đang tải album', `**${first.title}** và ${list.length - 1} bài khác...`)).catch(() => null);
    if (statusMsg) mq.nowPlayingMessage = statusMsg;
    await playNextTrack(guild.id);
    return { ok: true, count: list.length, playing: first.title };
}

// Tua bài đang phát tới giây targetSec (dùng chung cho slash /sek và prefix misek).
// Trả về { ok, error } — error là chuỗi tiếng Việt để hiển thị cho người dùng.
async function sekCurrentTrack(guildId, targetSec) {
    const mq = musicQueues.get(guildId);
    if (!mq || !mq.current) return { ok: false, error: '❌ Hiện **không có bài nào** đang phát để tua.' };
    const total = mq.current.duration || 0;
    if (total > 0 && targetSec >= total) {
        return { ok: false, error: `❌ Mốc tua vượt quá độ dài bài (**${formatDuration(total)}**). Hãy chọn thời điểm nhỏ hơn.` };
    }
    // Phát lại chính bài hiện tại từ giây yêu cầu, giữ nguyên hiệu ứng đang áp.
    const playback = await playNextTrack(guildId, { replayCurrent: true, seekSec: targetSec, effectKey: mq.effect || 'none' });
    return playback?.error ? { ok: false, error: playback.error } : { ok: true };
}

// 🧹 Dọn dẹp file tạm fragment mồ côi do yt-dlp để lại (tránh lỗi No such file or directory: '--Frag*')
function cleanupOrphanedMusicFragments() {
    try {
        // File không mang guild ID: lỗi ở một phòng không được xóa fragment
        // mà phòng khác đang tải. Chỉ dọn cache đã cũ khi mọi nguồn đều dừng.
        if ([...musicQueues.values()].some(mq => mq.currentProcess && !mq.currentProcess.killed && mq.currentProcess.exitCode == null)) return;
        const rootDir = __dirname;
        const files = fs.readdirSync(rootDir);
        for (const file of files) {
            if (/^-{1,2}Frag\d+(?:[._-].*)?$/.test(file)) {
                const fullPath = path.join(rootDir, file);
                try {
                    const stat = fs.lstatSync(fullPath);
                    if (!stat.isFile() || stat.isSymbolicLink() || Date.now() - stat.mtimeMs < 3600000) continue;
                    fs.unlinkSync(fullPath);
                    console.log(`🧹 [Music] Đã dọn file tạm fragment mồ côi: ${file}`);
                } catch {}
            }
        }
    } catch {}
}

//   • seekSec  — bắt đầu phát từ giây này (khôi phục phiên / lệnh /sek). >0 -> đi qua ffmpeg.
//   • effectKey — khóa hiệu ứng trong AUDIO_EFFECTS ('none' = không lọc). khác 'none' -> đi qua ffmpeg.
//   • replayCurrent — phát LẠI mq.current thay vì lấy bài kế (dùng cho seek / đổi hiệu ứng giữa bài).
async function playNextTrack(guildId, opts = {}) {
    const mq = musicQueues.get(guildId);
    if (mq?.sourceBlocked) return;
    if (!mq) return;
    if (opts.expectedTrack && mq.current !== opts.expectedTrack) return;

    // Cờ starting chỉ giữ chỗ cho khoảng "đã quyết định phát ngay nhưng CHƯA gọi được playNextTrack"
    // (giữa đó có await gửi tin nhắn). Vào tới đây thì mq.current được gán ngay trong cùng lượt đồng bộ
    // nên lượt gọi sau đã thấy được hàng đợi đang bận -> không cần giữ cờ nữa.
    mq.starting = false;

    const seekSec = Math.max(0, Math.floor(opts.seekSec || 0));
    const effectKey = opts.effectKey || mq.effect || 'none';
    const cooldown = youtubeRequests.status();
    if (cooldown && opts.replayCurrent && !opts.sourceRecovery && mq.currentResource && isYoutubeRequest(mq.current?.url)) {
        const { message } = classifyMusicSourceError(cooldown.reason);
        return { applied: false, error: message };
    }
    // Tua ngắn thường dùng pipe để tránh FFmpeg tải section bị crash trên host.
    // Khi ĐỔI HIỆU ỨNG, pipe phải giải mã và bỏ qua toàn bộ phần đầu bài trước khi
    // có thể phát byte đầu tiên, nên một bài đang ở phút 1–2 sẽ đứng im rất lâu.
    // Ưu tiên section riêng cho lượt đổi hiệu ứng; nếu section gặp lỗi -11 thì
    // coordinator bên dưới chuyển cả phiên sang pipe như trước.
    const effectTransition = opts.replayCurrent && seekSec > 0 && effectKey !== (mq.effect || 'none');
    const seekTransport = opts.seekTransport === 'pipe' || mq.sectionDisabled
        ? 'pipe'
        : opts.seekTransport === 'section' || effectTransition || seekSec > 120
            ? 'section'
            : 'pipe';
    // Khi tải bị 403, lần thử sau dùng bộ player_client tiếp theo.
    const clientAttempt = Math.max(0, Math.floor(opts.clientAttempt || 0));
    // HLS AAC/MP4 không đi được qua demux passthrough của voice; ép qua
    // FFmpeg giống đường hiệu ứng để Discord nhận PCM ổn định.
    const youtubeHlsAttempt = opts.youtubeHlsAttempt === true;
    const youtubeHlsTried = opts.youtubeHlsTried === true;
    const youtubeGuestAttempt = opts.youtubeGuestAttempt === true;
    const youtubeCookieAttempt = opts.youtubeCookieAttempt === true;
    const useFfmpeg = true; // Decoder PCM dùng chung cho mọi hiệu ứng, không mở lại nguồn khi đổi.
    const ffmpegPath = useFfmpeg ? getFfmpegPath() : null;
    // Khi binary còn đang tải, giữ nguyên bài đang nghe thay vì huỷ luồng rồi mới báo lỗi.
    if (opts.replayCurrent && !opts.sourceRecovery && !opts.effectRecovery && !clientAttempt && useFfmpeg && mq.currentResource && ffmpegPath !== 'ffmpeg' && !fs.existsSync(ffmpegPath)) {
        mq.textChannel?.send(buildMusicNoticePayload('Chưa thể đổi hiệu ứng hoặc tua',
            'Bộ xử lý âm thanh chưa sẵn sàng. Mimi giữ nguyên bài đang phát; hãy thử lại sau.', 0xF1C40F)).catch(() => null);
        return { applied: false };
    }

    // 🔒 Chống race "đổi hiệu ứng làm bot tự ngắt": mỗi lần gọi tạo 1 "thế hệ" mới. Bật cờ transitioning
    // để listener Idle bỏ qua sự kiện Idle "ảo" mà killCurrentProcess sắp gây ra (do hủy buffer bài đang
    // phát). Nếu có lệnh playNextTrack khác chen vào (skip/đổi bài giữa lúc tải), genId sẽ lệch -> lần cũ
    // KHÔNG được tự tắt cờ của lần mới. Cờ được tắt ở tất cả nhánh thoát bên dưới (kèm kiểm tra genId).
    const genId = (mq.playGeneration = (mq.playGeneration || 0) + 1);
    mq.transitioning = true;
    const clearTransition = () => { if (mq.playGeneration === genId) mq.transitioning = false; };

    killCurrentProcess(mq);

    let next;
    if (opts.replayCurrent && mq.current) {
        // Phát lại chính bài hiện tại (seek / đổi hiệu ứng) — KHÔNG đụng hàng đợi, KHÔNG áp lặp.
        next = mq.current;
    } else {
        // Nếu đang PHÁT LẠI bài hiện tại (do đổi âm lượng) thì bài đã được đưa về đầu hàng đợi thủ công
        // -> KHÔNG áp dụng logic lặp (tránh nhân đôi bài). Chỉ áp dụng lặp cho lần chuyển bài bình thường.
        // Người dùng CHỦ ĐỘNG bỏ qua (nút/lệnh skip) -> KHÔNG áp lặp 'bài' cho lần chuyển này, nếu không
        // bài vừa bỏ qua lại được đưa về đầu hàng đợi và phát lại ngay (nút Bỏ qua như không có tác dụng).
        const skipRequested = mq.skipRequested === true;
        mq.skipRequested = false;
        if (mq.pendingReplay) {
            mq.pendingReplay = false;
        } else if (mq.loop === 'track' && mq.current && !skipRequested) mq.queue.unshift(mq.current);
        else if (mq.loop === 'queue' && mq.current) mq.queue.push(mq.current);

        // Phát nguồn khác đã có trong hàng đợi khi YouTube đang nghỉ.
        const availableIndex = cooldown ? mq.queue.findIndex(track => !isYoutubeRequest(track.url)) : 0;
        next = mq.queue.splice(Math.max(0, availableIndex), 1)[0];
    }

    // 📻 AUTOPLAY RADIO: hết hàng đợi mà autoplay đang bật -> tự tìm bài liên quan để phát tiếp.
    if (!next && mq.autoplay && !opts.replayCurrent && !cooldown) {
        const seed = mq.lastSeed || mq.current;
        // Sau MỖI await ở đây phải kiểm tra lại: phiên có thể đã bị dừng/xoá (Dừng & Thoát, rời kênh)
        // hoặc có lượt phát mới chen vào. Nếu cứ chạy tiếp, lần gọi cũ sẽ spawn yt-dlp mồ côi (không ai
        // kill được vì mq đã rời Map) và ghi đè con trỏ tiến trình của thế hệ mới.
        const stale = () => musicQueues.get(guildId) !== mq || mq.playGeneration !== genId;
        let radioTrack = await findRadioTrack(seed, mq.playedUrls);
        if (stale()) { clearTransition(); return; }
        // Mix của seed đã cạn (mọi bài trong đó đều đã phát) -> trượt seed sang bài vừa phát để "đài"
        // đi tiếp thay vì tự chết giữa phiên 24/7.
        if (!radioTrack && mq.current && mq.current !== seed && !youtubeRequests.status()) {
            radioTrack = await findRadioTrack(mq.current, mq.playedUrls);
            if (stale()) { clearTransition(); return; }
            if (radioTrack) mq.lastSeed = mq.current;
        }
        if (radioTrack) {
            radioTrack.requestedBy = '📻 Autoplay (radio)'; // bài do radio tự chọn
            radioTrack.autoplayed = true;
            next = radioTrack;
        }
        // Bài người dùng thêm TRONG LÚC chờ radio (lệnh chỉ push vào hàng đợi vì mq.current chưa bị xoá)
        // -> lấy ra phát, nếu không bài đó bị bỏ rơi cùng thông báo "Hàng đợi đã hết".
        if (!next) next = mq.queue.shift();
    }

    if (!next) {
        // Vô hiệu hóa nút ở tin "Đang phát" cũ (V2: thay bằng container thông báo không nút)
        mq.current = null;
        mq.currentResource = null;
        stopProgressUpdater(mq);
        musicStore.clearSession(guildId); // hết bài -> không còn gì để khôi phục sau restart
        const stillEnding = () => musicQueues.get(guildId) === mq && !mq.current && mq.playGeneration === genId;
        const endPayload = buildMusicNoticePayload('Hàng đợi đã hết', mq.stay247
            ? 'Mimi vẫn ở trong phòng vì chế độ **24/7** đang bật. Thêm bài với `/play` để nghe tiếp.'
            : 'Thêm bài với `/play` để nghe tiếp. Mimi sẽ rời kênh thoại sau **2 phút** nếu chưa có bài mới.', 0x99AAB5);
        if (mq.nowPlayingMessage) {
            await writeMusicPanel.finish(mq, endPayload, {
                isCurrent: stillEnding
            }).catch(() => null);
        } else if (mq.textChannel) {
            const fresh = await mq.textChannel.send(endPayload).catch(() => null);
            if (stillEnding()) mq.nowPlayingMessage = fresh;
            else if (fresh && musicQueues.get(guildId)?.nowPlayingMessage?.id !== fresh.id) await fresh.delete().catch(() => null);
        }
        if (!stillEnding()) return;
        mq.idleTimeout = setTimeout(() => {
            const m = musicQueues.get(guildId);
            // stay247 bật -> giữ kết nối, không auto-leave dù hết bài
            if (m === mq && m.playGeneration === genId && !m.stay247 && !m.current && m.queue.length === 0) {
                m.connection.destroy();
                musicQueues.delete(guildId);
                musicStore.clearSession(guildId);
            }
        }, 120000);
        clearTransition(); // hết hàng đợi thật sự -> mở lại cờ để lượt phát sau hoạt động bình thường
        return;
    }

    if (mq.idleTimeout) { clearTimeout(mq.idleTimeout); mq.idleTimeout = null; }
    mq.current = next;
    // Ghi nhớ url đã phát để autoplay không lặp; seed radio chỉ lấy từ bài NGƯỜI DÙNG chọn
    // (bài autoplayed không cập nhật seed) để "đài" luôn bám sở thích gốc.
    if (next.url) {
        if (!mq.playedUrls) mq.playedUrls = new Set();
        mq.playedUrls.add(next.url);
        // Chỉ giữ 100 url gần nhất: phiên 24/7 chạy nhiều ngày sẽ phình bộ nhớ, và khi mọi bài trong
        // mix đều bị lọc thì autoplay hết bài để phát. Set giữ thứ tự chèn -> xoá url cũ nhất trước.
        while (mq.playedUrls.size > 100) mq.playedUrls.delete(mq.playedUrls.values().next().value);
    }
    if (!next.autoplayed) mq.lastSeed = next;
    if (mq.skipVotes) mq.skipVotes.clear(); // reset phiếu bỏ qua khi sang bài mới
    mq.effect = effectKey;
    // seekBase = số giây đã "bỏ qua" ở đầu bài. Thanh tiến trình = seekBase + playbackDuration
    // (playbackDuration chỉ đếm thời gian ĐÃ phát của resource hiện tại, nên khi tua phải cộng bù).
    mq.seekBase = seekSec;
    // Lưu ảnh chụp phiên để khôi phục nếu bot restart (ghi mỗi lần chuyển bài)
    persistSession(guildId);

    const isCurrentPlayback = () => musicQueues.get(guildId) === mq && mq.playGeneration === genId && mq.current === next;
    // Retry client/fallback YouTube chỉ áp dụng cho track YouTube. SoundCloud
    // dùng format/luồng riêng; nếu nó lỗi phải chuyển queue, không tìm lại
    // chính SoundCloud vô hạn khiến bài kế tiếp không bao giờ chạy.
    const isYoutubePlayback = isYoutubeRequest(next.url);
    if (isYoutubePlayback) {
        const requestController = new AbortController();
        mq.youtubeRequestController = requestController;
        try {
            const waitMs = opts.sourceDeadline ? Math.max(0, opts.sourceDeadline - Date.now() - 2000) : undefined;
            const waitForSlot = youtubeRequests.acquire({ signal: requestController.signal, waitMs });
            if (waitForSlot) await waitForSlot;
        } catch (error) {
            if (!isCurrentPlayback() || requestController.signal.aborted) return;
            const safe = classifyMusicSourceError(error);
            handlePlaybackFailure(guildId, mq, next, safe.message, safe.code);
            return { applied: false, error: safe.message };
        }
        if (!isCurrentPlayback() || requestController.signal.aborted) return;
        mq.youtubeRequestController = null;
    }
    const youtubeClientArgs = youtubeGuestAttempt ? 'youtube:player_client=web_embedded'
        : YT_DOWNLOAD_CLIENT_FALLBACKS[clientAttempt] || 'youtube:player_client=default';
    let failureStarted = false;
    let sourcePending = false;
    let sourceRecovering = false;
    let playbackStarted = false;
    let deferredFailure = null;
    let deferredEnd = false;
    let sourceSettlementTimer = null;
    let transitionSafety;
    let onPlayingClear;
    let recoverSourceFailure;
    // Chia sẻ một ngân sách giữa các client YouTube, không bắt người nghe
    // chờ lại đủ một deadline mới cho từng lần thử.
    // Giới hạn lượt thử YouTube đầu để phòng voice không im lặng quá lâu khi
    // CDN/PO đã mất nhiều giây mà chưa có byte đầu; lượt fallback SoundCloud
    // vẫn chạy trong cùng một coordinator, không cộng thêm một deadline mới.
    let sourceDeadline = opts.sourceDeadline || Date.now() + youtubeTimeouts.startMs;
    let sourceFailureCode = opts.sourceRecovery ? opts.sourceFailureCode : null;
    const cleanupTransition = () => {
        if (transitionSafety) clearTimeout(transitionSafety);
        if (onPlayingClear) mq.player.off(voiceLib.AudioPlayerStatus.Playing, onPlayingClear);
        if (mq.clearPlaybackTransition === cleanupTransition) mq.clearPlaybackTransition = null;
    };
    mq.clearPlaybackTransition = cleanupTransition;
    const clearPlaybackEnd = () => {
        if (sourceSettlementTimer) { clearTimeout(sourceSettlementTimer); sourceSettlementTimer = null; }
        if (mq.clearPlaybackEnd === clearPlaybackEnd) mq.clearPlaybackEnd = null;
    };
    const failPlayback = (shortErr, { force = false, filterFailure = false } = {}) => {
        if (!isCurrentPlayback() || failureStarted || (sourceRecovering && !force)) return;
        // Cả section lẫn pipe có thể đóng đầu ra trước khi yt-dlp báo403/-11.
        // Ưu tiên nguyên nhân tải; lỗi input/Idle/timeout không chứng minh bộ lọc hỏng.
        // Lỗi filter đã được FFmpeg xác nhận không cần chờ source đang bị backpressure.
        if (!force && !filterFailure && sourcePending && mq.currentResource) {
            deferredFailure ??= shortErr;
            if (playbackStarted) armSourceSettlementDeadline();
            return;
        }
        failureStarted = true;
        if (filterFailure && opts.replayCurrent && effectKey !== 'none' && !opts.effectRecovery) {
            const resumeSec = Math.max(seekSec, getPlaybackSec(mq));
            console.warn(`[Music] Khôi phục không hiệu ứng ở server ${guildId} (${effectKey}): ${shortErr}`);
            mq.textChannel?.send(buildMusicNoticePayload('Đã tắt hiệu ứng để tiếp tục bài',
                'Bộ xử lý hiệu ứng gặp lỗi. Mimi thử phát tiếp bài hiện tại và giữ hàng đợi.', 0xF1C40F)).catch(() => null);
            return playNextTrack(guildId, {
                ...opts,
                replayCurrent: true, expectedTrack: next, seekSec: resumeSec,
                effectKey: 'none', effectRecovery: true, seekTransport,
                clientAttempt
            }).catch(err => console.error('[Music] Không thể khôi phục sau lỗi hiệu ứng:', err?.message));
        }
        clearTransition();
        handlePlaybackFailure(guildId, mq, next, shortErr, sourceFailureCode);
    };
    mq.onPlaybackFailure = failPlayback;
    const advancePlayback = () => {
        if (!isCurrentPlayback() || failureStarted || sourceRecovering) return;
        failureStarted = true;
        return playNextTrack(guildId).catch(err => console.error('[Music] Lỗi chuyển bài:', err?.message));
    };
    const armSourceSettlementDeadline = () => {
        if (sourceSettlementTimer) return;
        mq.clearPlaybackEnd = clearPlaybackEnd;
        sourceSettlementTimer = setTimeout(() => {
            clearPlaybackEnd();
            failPlayback('Quá thời gian chờ kết quả nguồn nhạc sau khi luồng âm thanh kết thúc.', { force: true });
        }, 5000);
        sourceSettlementTimer.unref?.();
    };
    mq.clearPlaybackEnd = clearPlaybackEnd;
    mq.onPlaybackEnd = () => {
        if (!isCurrentPlayback() || failureStarted || sourceRecovering) return;
        if (!playbackStarted) return failPlayback('Luồng âm thanh kết thúc trước khi phát được.');
        // EOF audio có thể tới trước close/reject của yt-dlp. Giữ resource/vị trí đang
        // nghe tối đa5giây để phân biệt hết bài thật với lỗi tải, ở cả hai transport.
        if (sourcePending) {
            deferredEnd = true;
            armSourceSettlementDeadline();
            return;
        }
        return advancePlayback();
    };

    // Tính cả thời gian chờ demux. Pipe phải giải mã phần bị tua qua, nên cho
    // thêm thời gian có giới hạn với mix dài thay vì luôn ngắt ở 45 giây.
    const normalStartupBudgetMs = seekSec === 0
        // Embedded đã đo byte đầu ở13.2s dù không cần PO. Dùng ngân sách16s
        // cho đường này cả khi provider tắt; client PO cũng có thể cần challenge.
        ? Math.max(1, Math.min(isYoutubePlayback && (youtubeTimeouts.proxied || youtubePoProvider.snapshot().ready
            || /player_client=web_embedded(?:$|[;,])/.test(youtubeClientArgs)) ? youtubeTimeouts.startMs : 12000,
            sourceDeadline - Date.now()))
        : seekTransport === 'pipe' ? Math.min(180000, 45000 + seekSec * 100) : 45000;
    // Deadline HLS áp dụng cả khi khôi phục giữa bài; không mở lại cửa sổ
    // 45–180 giây chỉ vì lượt phát có seekSec khác 0.
    const startupBudgetMs = youtubeHlsAttempt || youtubeGuestAttempt
        ? Math.max(1, Math.min(normalStartupBudgetMs, sourceDeadline - Date.now()))
        : normalStartupBudgetMs;
    transitionSafety = setTimeout(() => {
        if (!isCurrentPlayback() || sourceRecovering || playbackStarted) return;
        cleanupTransition();
        console.warn(`[Music] Hết thời gian khởi động server=${guildId} seek=${seekSec} transport=${seekTransport} budgetMs=${startupBudgetMs}`);
        if (recoverSourceFailure) {
            recoverSourceFailure(Object.assign(new Error('Nguồn audio timed out trước gói phát đầu tiên.'), { musicStartupTimeout: true }))
                .catch(() => failPlayback('Nguồn nhạc phản hồi quá chậm.', { force: true }));
        } else failPlayback('Nguồn nhạc phản hồi quá chậm.', { force: true });
    }, startupBudgetMs);
    transitionSafety.unref?.();
    try {
        // Gọi yt-dlp dưới dạng tiến trình con, xuất thẳng audio (webm/opus) ra stdout,
        // discord.js/voice sẽ tự demux Opus từ webm mà KHÔNG cần cài thêm ffmpeg riêng.
        // Tuyệt đối không dùng concurrentFragments khi xuất pipe ra stdout ('-') để tránh
        // lỗi tạo file tạm '--Frag*' bị No such file or directory trên stream HLS/DASH dài.
        const ytdlOpts = {
            ignoreConfig: true,
            output: '-',
            // Ưu tiên WebM/Ogg nhưng luôn có fallback `bestaudio/best`. Không khóa
            // acodec=opus vì một số YouTube client trả metadata nhưng không công bố
            // format Opus, khiến yt-dlp báo Requested format is not available rồi
            // chuyển nhầm sang SoundCloud.
            format: isYoutubePlayback && youtubeHlsAttempt
                ? YT_HLS_AUDIO_FORMAT
                : isYoutubePlayback ? 'bestaudio[ext=webm]/bestaudio[ext=ogg]/bestaudio/best' : 'bestaudio/best',
            noPlaylist: true,
            noWarnings: true,
            quiet: true,
            noPart: true,
            // Audio pipe không nên treo hàng chục giây khi URL YouTube hết hạn
            // hoặc IP host bị từ chối. Hai lượt retry đủ cho một fragment lỗi;
            // sau đó recovery sẽ thử client gộp hoặc chuyển nguồn có kiểm soát.
            socketTimeout: isYoutubePlayback ? youtubeTimeouts.socketTimeoutSec : 6,
            // Chunk HTTP nhỏ tránh giữ một socket cho toàn bộ mix nhiều giờ.
            httpChunkSize: '10M',
            retries: 3,
            fragmentRetries: 3,
            skipUnavailableFragments: true,
            bufferSize: '1024K',
            forceIpv4: true
        };
        // Ưu tiên client khách đã tải và tạo gói Opus trên chính host.
        const nativeGuest = isYoutubePlayback && !youtubeGuestAttempt && !youtubeCookieAttempt
            && isVerifiedNativeYoutubeGuest(youtubeLinkVerification);
        const verifiedCookie = isYoutubePlayback && !youtubeGuestAttempt && !nativeGuest ? getVerifiedYoutubeCookie() : null;
        const cookiePath = verifiedCookie?.path
            || (isYoutubePlayback && youtubeCookieAttempt && !youtubeGuestAttempt ? getCookieFilePath() : null);
        if (cookiePath) ytdlOpts.cookies = cookiePath;
        if (isYoutubePlayback) {
            ytdlOpts.jsRuntimes = 'node';
            ytdlOpts.remoteComponents = 'ejs:github';
            ytdlOpts.retries = 0;
            ytdlOpts.extractorRetries = 0;
            Object.assign(ytdlOpts, youtubePoProvider.options(youtubeClientArgs, { nativeClient: nativeGuest || Boolean(verifiedCookie) }));
        }
        if (seekSec > 0 && seekTransport === 'section') {
            // Tải thẳng từ mốc thời gian khi tua hoặc khi đổi hiệu ứng -> không bắt ffmpeg đọc/bỏ qua hàng MB dữ liệu qua pipe
            ytdlOpts.downloadSections = `*${seekSec}-inf`;
            ytdlOpts.ffmpegLocation = ffmpegPath;
        }
        // Đây là audio streaming, không phải kết quả JSON. Execa mặc định gom stdout
        // thành chuỗi tới maxBuffer100MB: mix dài bị kill, audio binary tràn vào err.message.
        // Đọc stderr có giới hạn bên dưới; stdout chỉ đi qua buffer/player với backpressure.
        const ytdlProcess = ytDlpExec.exec(validateMusicUrl(next.url), ytdlOpts, {
            stdio: ['ignore', 'pipe', 'pipe'], buffer: false
        });

        let stderrBuffer = '';
        ytdlProcess.stderr?.on('data', (chunk) => {
            stderrBuffer += chunk.toString();
            if (stderrBuffer.length > 4000) stderrBuffer = stderrBuffer.slice(-4000); // tránh phình bộ nhớ
            if (isYoutubePlayback && isCurrentPlayback() && !failureStarted && !sourceRecovering
                && youtubeRequests.observe(stderrBuffer)) {
                recoverSourceFailure?.(new Error('YouTube tạm dừng yêu cầu')).catch(() => failPlayback('Nguồn YouTube tạm dừng.', { force: true }));
            }
        });

        // Bắt lỗi khi tiến trình yt-dlp thoát bất thường (đây là lỗi BẤT ĐỒNG BỘ,
        // không được try/catch phía trên bắt được — phải lắng nghe riêng như thế này)
        sourcePending = true;
        ytdlProcess.then(() => {
            if (!isCurrentPlayback() || failureStarted) return;
            sourcePending = false;
            clearPlaybackEnd();
            if (deferredFailure !== null) {
                const shortErr = deferredFailure;
                deferredFailure = null;
                return failPlayback(shortErr);
            }
            if (deferredEnd) { deferredEnd = false; return advancePlayback(); }
        }, recoverSourceFailure = async (err) => {
            if (!isCurrentPlayback() || failureStarted || sourceRecovering) return;
            const recoveryEffect = mq.effect || effectKey;
            // Lỗi giữa bài cần một cửa sổ phục hồi mới; chỉ các lần thử chưa
            // phát được packet nào mới chia sẻ deadline khởi động ban đầu.
            if (playbackStarted) sourceDeadline = Date.now() + youtubeTimeouts.startMs;
            cleanupTransition();
            sourcePending = false;
            sourceRecovering = true;
            if (err?.musicStartupTimeout) {
                try { ytdlProcess.kill('SIGKILL'); } catch { /* Lượt timeout chỉ dừng nguồn của thế hệ này. */ }
            }
            deferredFailure = null;
            deferredEnd = false;
            clearPlaybackEnd();
            // message của execa có thể kèm toàn bộ stdout nhị phân. Chỉ dùng stderr,
            // shortMessage hoặc lỗi thường không có thuộc tính stdout.
            const rawErr = (stderrBuffer || err.stderr || err.shortMessage
                || (Object.hasOwn(err, 'stdout') ? `yt-dlp thoát với mã ${err.exitCode ?? err.code ?? 'không rõ'}` : err.message)
                || 'Không rõ lỗi tải nhạc').slice(-4000);
            const safeError = classifyMusicSourceError(rawErr);
            invalidateYoutubeCookieOnError(verifiedCookie, safeError.code);
            const rootError = selectMusicSourceError(sourceFailureCode, rawErr);
            sourceFailureCode = rootError.code;
            console.error(`❌ [Music] yt-dlp lỗi khi phát "${next.title}" ở server ${guildId}:`, safeError.code);

            if (isYoutubePlayback && youtubeRequests.observe(rawErr)) {
                sourceRecovering = false;
                return failPlayback(rootError.message, { force: true });
            }
            cleanupOrphanedMusicFragments();

            // ffmpeg do yt-dlp chạy trực tiếp với URL có thể crash khi tải section. Thử lại
            // đúng bài/mốc/client/hiệu ứng MỘT lần qua stdout đầy đủ và tua bằng ffmpeg cục bộ.
            // Thế hệ mới vô hiệu hoá mọi lỗi/Idle/timer muộn của hai tiến trình đang bị huỷ.
            if (seekSec > 0 && seekTransport === 'section' && !youtubeHlsAttempt && /ffmpeg.*(?:exited|segmentation|SIGSEGV|crash)/i.test(rawErr)) {
                mq.sectionDisabled = true;
                failureStarted = true;
                const resumeSec = Math.max(seekSec, getPlaybackSec(mq));
                console.warn(`[Music] Chuyển sang tua qua pipe sau lỗi tải section ở server ${guildId}.`);
                return playNextTrack(guildId, {
                    ...opts,
                    replayCurrent: true,
                    expectedTrack: next,
                    seekSec: resumeSec,
                    effectKey: recoveryEffect,
                    clientAttempt,
                    sourceRecovery: true,
                    sourceFailureCode,
                    seekTransport: 'pipe'
                }).catch(e => console.error('[Music] Không thể phát lại qua pipe:', classifyMusicSourceError(e).code));
            }

            if (/ffmpeg|ffprobe/i.test(rawErr)) {
                sourceRecovering = false;
                return failPlayback(safeError.message);
            }

            const embeddedClientFailed = /player_client=web_embedded(?:$|[;,])/.test(YT_DOWNLOAD_CLIENT_FALLBACKS[clientAttempt] || '')
                && safeError.code === 'SOURCE_FAILED';
            const isRetryable = embeddedClientFailed || ['NETWORK', 'TIMEOUT', 'HTTP_403', 'FORMAT_UNAVAILABLE', 'AUTH_REQUIRED', 'SOURCE_FAILED'].includes(safeError.code) || /403|forbidden|Requested format is not available|Sign in to confirm you|bot|confirm you’re not a bot|needs_auth|login|Unable to download|No such file|Frag|timeout|IncompleteRead|HTTP Error 5|Connection reset|timed out|network/i.test(rawErr);
            const nextAttempt = clientAttempt + 1;
            const authRequired = safeError.code === 'AUTH_REQUIRED';
            const nextClient = YT_DOWNLOAD_CLIENT_FALLBACKS[nextAttempt] || '';
            const authCompatibleClient = /player_client=(?:web_embedded|default|mweb)(?:$|[;,])/i.test(nextClient);

            // Chỉ khi guest bị YouTube yêu cầu đăng nhập mới thử lại bằng
            // cookies. Lượt cookie có deadline riêng và vẫn giữ đúng video.
            const cookieSourcePath = isYoutubePlayback ? getCookieFilePath() : null;
            if (isYoutubePlayback && !verifiedCookie && !youtubeGuestAttempt && !youtubeCookieAttempt
                && !opts.youtubeCookieTried && authRequired && cookieSourcePath) {
                console.warn(`[Music] YouTube yêu cầu đăng nhập, thử phiên xác thực cho server ${guildId}.`);
                return playNextTrack(guildId, { ...opts, replayCurrent: true, expectedTrack: next,
                    seekSec: Math.max(seekSec, getPlaybackSec(mq)), effectKey: recoveryEffect,
                    seekTransport, sourceDeadline: Date.now() + youtubeTimeouts.startMs,
                    clientAttempt: 0, sourceRecovery: true, sourceFailureCode,
                    youtubeCookieAttempt: true, youtubeCookieTried: true,
                    youtubeGuestAttempt: false, youtubeGuestTried: false,
                    youtubeHlsAttempt: false, youtubeHlsTried: false });
            }

            // Nếu lượt có cookie hoặc client chính gặp 403/auth, thử đúng một
            // lần guest web_embedded. Lượt này không mang cookie tài khoản.
            const guestResumeSec = Math.max(seekSec, getPlaybackSec(mq));
            const guestEligibleClient = youtubeClientArgs === 'youtube:player_client=default,-web_embedded'
                || youtubeCookieAttempt;
            const retryGuest = !youtubeGuestAttempt && guestEligibleClient && !opts.youtubeGuestTried && isRetryable
                && ['AUTH_REQUIRED', 'HTTP_403', 'TIMEOUT', 'NETWORK', 'SOURCE_FAILED'].includes(safeError.code);
            if (isYoutubePlayback && retryGuest && (guestResumeSec === 0 || !mq.sectionDisabled)) {
                console.warn(`[Music] Thử nguồn YouTube công khai cho server ${guildId}.`);
                return playNextTrack(guildId, { ...opts, replayCurrent: true, expectedTrack: next,
                    seekSec: guestResumeSec, effectKey: recoveryEffect,
                    seekTransport: guestResumeSec > 0 ? 'section' : 'pipe', sourceDeadline: Date.now() + youtubeTimeouts.startMs,
                    clientAttempt: 0, sourceRecovery: true, sourceFailureCode,
                    youtubeGuestAttempt: true, youtubeGuestTried: true,
                    youtubeCookieAttempt: false, youtubeCookieTried: youtubeCookieAttempt || opts.youtubeCookieTried === true,
                    youtubeHlsAttempt: false, youtubeHlsTried: true });
            }

            // Thử client kế tiếp trước HLS, trong cùng deadline. HLS có cửa sổ
            // riêng10s: đặt trước client sẽ luôn ăn hết thời gian của client đó.
            if (isYoutubePlayback && !youtubeGuestAttempt && isRetryable && Date.now() < sourceDeadline - 2000 && (!authRequired || authCompatibleClient) && nextAttempt < YT_DOWNLOAD_CLIENT_FALLBACKS.length) {
                console.warn(`🔁 [Music] Thử lại client #${nextAttempt} cho "${next.title}".`);
                playNextTrack(guildId, {
                    ...opts,
                    replayCurrent: true,
                    expectedTrack: next,
                    seekSec: Math.max(seekSec, getPlaybackSec(mq)),
                    effectKey: recoveryEffect,
                    // Giữ nguyên đường section khi thử client YouTube kế tiếp.
                    // Nếu bỏ qua trường này, lượt retry ở mốc <=120s sẽ quay về
                    // pipe và lại phải đọc toàn bộ phần đầu bài.
                    seekTransport,
                    sourceDeadline,
                    clientAttempt: nextAttempt,
                    sourceRecovery: true,
                    sourceFailureCode,
                    youtubeHlsAttempt: false,
                    youtubeHlsTried
                }).catch(e => console.error(`❌ [Music] Lỗi khi thử lại client cho "${next.title}":`, classifyMusicSourceError(e).code));
                return;
            }

            // Có host bị YouTube từ chối URL DASH sau khi đã cấp PO Token,
            // nhưng vẫn tải được playlist HLS. Thử đúng một lần bằng đường
            // HLS + FFmpeg sau các client trong ngân sách; nếu vẫn lỗi thì kết thúc
            // hoặc đổi nguồn theo lựa chọn của người dùng. Không lặp HLS vô hạn.
            const poReady = youtubePoProvider.snapshot().ready === true;
            const hlsResumeSec = Math.max(seekSec, getPlaybackSec(mq));
            // HLS giữa bài phải tải section thẳng tới mốc phát. Nếu host đã
            // vô hiệu hóa section thì bỏ lượt HLS, tránh tải lại toàn bộ đầu bài.
            if (isYoutubePlayback && !youtubeGuestAttempt && isRetryable && !['AUTH_REQUIRED', 'INVALID_COOKIES'].includes(safeError.code)
                && poReady && !youtubeHlsAttempt && !youtubeHlsTried
                && (hlsResumeSec === 0 || !mq.sectionDisabled)) {
                const hlsDeadline = Date.now() + 10000;
                console.warn(`🔁 [Music] Thử luồng HLS YouTube cho "${next.title}" trước khi đổi nguồn.`);
                playNextTrack(guildId, {
                    ...opts,
                    replayCurrent: true,
                    expectedTrack: next,
                    seekSec: hlsResumeSec,
                    effectKey: recoveryEffect,
                    seekTransport: hlsResumeSec > 0 ? 'section' : 'pipe',
                    sourceDeadline: hlsDeadline,
                    clientAttempt,
                    sourceRecovery: true,
                    sourceFailureCode,
                    youtubeHlsAttempt: true,
                    youtubeHlsTried: true
                }).catch(e => console.error(`❌ [Music] Lỗi khi thử HLS YouTube cho "${next.title}":`, classifyMusicSourceError(e).code));
                return;
            }


            // Chỉ người chọn Tự động mới cho phép thay bản thu bằng SoundCloud.
            if (isYoutubePlayback && next.requestedSource === 'auto' && next.allowSourceFallback === true && !next.scFallbackAttempted) {
                console.warn(`🔄 [Music] Nguồn YouTube gặp sự cố ("${next.title}") -> Tự động tìm nguồn phát SoundCloud...`);
                try {
                    const scQuery = buildSoundcloudFallbackQuery(next.title, next.author);
                    const scTrack = await searchSoundcloud(scQuery, {
                        author: next.author,
                        duration: next.duration,
                        // Tìm dự phòng ngắn hơn nguồn chính; không giữ phòng
                        // thoại im lặng thêm khi SoundCloud cũng không có bài.
                        timeoutMs: 5500
                    });
                    if (!isCurrentPlayback()) return;
                    next.scFallbackAttempted = true;
                    if (scTrack && scTrack.url) {
                        console.log(`[Music] Đã tìm thấy nguồn SoundCloud; đang nạp âm thanh ở server ${guildId}.`);
                        next.originalUrl ||= next.url;
                        next.url = scTrack.url;
                        next.source = 'SoundCloud';
                        next.title = scTrack.title || next.title;
                        next.duration = Number(scTrack.duration) || 0;
                        next.thumbnail = scTrack.thumbnail || next.thumbnail;
                        next.pendingSourceNotice = authRequired ? 'YouTube yêu cầu xác thực nguồn phát' : 'YouTube không tải được âm thanh';
                        persistSession(guildId);
                        return playNextTrack(guildId, {
                            ...opts,
                            replayCurrent: true,
                            expectedTrack: next,
                            seekSec: 0,
                            effectKey: recoveryEffect,
                            sourceDeadline: Date.now() + 12000,
                            clientAttempt: 0,
                            sourceFailureCode: null,
                            youtubeHlsAttempt: false,
                            youtubeHlsTried: true
                        });
                    }
                } catch (scErr) {
                    if (!isCurrentPlayback()) return;
                    next.scFallbackAttempted = true;
                    console.error('❌ [Music] Lỗi fallback sang SoundCloud:', classifyMusicSourceError(scErr).code);
                }
            }

            const shortErr = rootError.message;
            sourceRecovering = false;
            return failPlayback(shortErr);
        }).catch(err => {
            // Bắt cả lỗi từ handler settlement; không để Promise của tiến trình thành
            // unhandled rejection. Không xử lý hoặc dọn resource của thế hệ mới.
            if (!isCurrentPlayback()) return;
            const safeError = classifyMusicSourceError(err);
            console.error('[Music] Lỗi xử lý kết quả tải nhạc:', safeError.code);
            failPlayback(safeError.message, { force: true });
        });

        mq.currentProcess = ytdlProcess;

        // Chèn bộ đệm nguồn (~4MB) giữa yt-dlp và AudioPlayer.
        // yt-dlp tải nhanh và đổ dữ liệu vào đây; player đọc ra với nhịp ổn định.
        // Khi mạng/host chậm 1 nhịp, player vẫn còn dữ liệu trong buffer để phát tiếp,
        // tránh hiện tượng "đói stream" gây giật/văng ngang.
        const audioBuffer = new StartupAudioBuffer({ highWaterMark: 1 << 22, prebufferBytes: 32 << 10, maxWaitMs: 1500 });
        ytdlProcess.stdout.pipe(audioBuffer);
        // Nếu stdout lỗi thì hủy buffer để không treo tiến trình
        ytdlProcess.stdout.on('error', () => audioBuffer.destroy());
        mq.currentBuffer = audioBuffer;

        let resource;
        if (useFfmpeg) {
            const ff = spawnFfmpegAudio(audioBuffer, {
                pipeSeekSec: seekTransport === 'pipe' ? seekSec : 0,
                effectKey: 'none'
            });
            if (!ff) {
                failPlayback('Không thể khởi động bộ xử lý âm thanh ffmpeg.');
                return;
            } else {
                mq.currentFfmpeg = ff;
                let ffErr = '';
                ff.stderr?.on('data', (chunk) => { ffErr += chunk.toString(); if (ffErr.length > 2000) ffErr = ffErr.slice(-2000); });
                ff.on('error', (e) => {
                    if (!isCurrentPlayback()) return;
                    const safeError = classifyMusicSourceError(e);
                    console.error(`❌ [Music] ffmpeg lỗi ở server ${guildId}:`, safeError.code);
                    failPlayback(safeError.message);
                });
                ff.on('close', (code) => {
                    if (!isCurrentPlayback() || code === 0) return;
                    const safeError = classifyMusicSourceError(ffErr || 'ffmpeg');
                    console.error(`❌ [Music] ffmpeg thoát ở server ${guildId}:`, code, safeError.code);
                    const inputFailure = /Error opening input|Invalid data found|Error during demuxing|HTTP (?:error|Error)|Input\/output error/i.test(ffErr);
                    const filterFailure = !inputFailure && /No such filter|Error (?:initializing|reinitializing) (?:complex )?filters?|Error applying option.*filter|Unable to parse option value.*(?:atempo|asetrate|bass|treble|tremolo|apulsator|dynaudnorm)/i.test(ffErr);
                    failPlayback(safeError.message, { filterFailure });
                });
                if (!isCurrentPlayback()) {
                    try { ff.kill('SIGKILL'); } catch { /* bỏ qua */ }
                    try { ytdlProcess.kill('SIGKILL'); } catch { /* bỏ qua */ }
                    return;
                }
                const liveSession = createLiveEffectSession({ input: ff.stdout, spawn, ffmpegPath,
                    createAudioResource: voiceLib.createAudioResource, StreamType: voiceLib.StreamType,
                    PcmFrameChunker, effects: AUDIO_EFFECTS, seekSec });
                mq.liveEffectSession = liveSession;
                const initialCandidate = liveSession.createCandidate(effectKey, { volume: mq.volume });
                mq.currentEffectCandidate = initialCandidate;
                initialCandidate.completion.then(result => {
                    if (result.code !== 0 && mq.currentResource === initialCandidate.resource) failPlayback(result.errorText, { filterFailure: true });
                });
                resource = initialCandidate.resource;
                liveSession.start();
            }
        }
        if (!isCurrentPlayback()) { try { resource.playStream?.destroy(); } catch {} return; }
        if (resource.volume) resource.volume.setVolume(mq.volume);
        mq.currentResource = resource;
        const codec = resource.encoder?.constructor?.type || (useFfmpeg ? 'unknown' : 'passthrough/ffmpeg');
        console.log(`[MusicAudio] server=${guildId} effect=${effectKey} codec=${codec} transport=${seekTransport}`);
        mq.clearAudioDiagnostics = monitorMusicResource(resource, {
            player: mq.player,
            active: () => isCurrentPlayback() && mq.player.state.status === voiceLib.AudioPlayerStatus.Playing,
            report: stats => console.warn(`[MusicAudio] server=${guildId} effect=${effectKey} codec=${codec} underruns=${stats.underruns} lateReads=${stats.lateReads} maxGapMs=${stats.maxGapMs}`)
        });
        // Đăng ký trước play(): resource đã có dữ liệu có thể phát Playing ngay trong lời gọi này.
        // Chỉ resource mới được mở cờ; listener/timer cũ phải được gỡ khi skip/stop/đổi hiệu ứng.
        onPlayingClear = (_oldState, newState) => {
            if (!isCurrentPlayback() || newState?.resource !== mq.currentResource) return;
            playbackStarted = true;
            sourceFailureCode = null;
            console.log(`[MusicAudio] server=${guildId} state=playing source=${isYoutubePlayback ? 'youtube' : 'soundcloud'} transport=${youtubeHlsAttempt ? 'hls' : seekTransport}${nativeGuest ? ' client=native_guest' : ''}`);
            cleanupTransition();
            clearTransition();
            // ✅ CHỈ reset bộ đếm lỗi khi bài THẬT SỰ phát được (vào trạng thái Playing), KHÔNG reset ngay
            // sau play(). Nếu reset sau play() thì bài "tải được vài byte rồi premature close" vẫn kịp reset
            // về 0 trước khi lỗi async tới -> cầu dao dao động 0→1→0→1, không bao giờ chạm ngưỡng -> spam lỗi.
            mq.consecutiveFailures = 0;
            if (next.pendingSourceNotice) {
                const reason = next.pendingSourceNotice;
                delete next.pendingSourceNotice;
                mq.textChannel?.send(buildMusicNoticePayload('Đang phát từ SoundCloud', `${reason}. Mimi đã phát được bản **${next.title}** từ SoundCloud; bản thu có thể khác bản YouTube.`, 0x00D2D3)).catch(() => null);
            }
            if (deferredFailure !== null) {
                if (sourcePending) armSourceSettlementDeadline();
                else {
                    const shortErr = deferredFailure;
                    deferredFailure = null;
                    failPlayback(shortErr);
                }
            }
        };
        mq.clearPlaybackTransition = cleanupTransition;
        mq.player.on(voiceLib.AudioPlayerStatus.Playing, onPlayingClear);
        mq.player.play(resource);

        // Dùng LẠI chính tin nhắn trạng thái (VD "Đang tải...") làm tin "Đang phát" bằng cách EDIT nó.
        // NGUYÊN NHÂN bug "thông báo vẫn Đang tải nhưng đã phát nhạc": trước đây tin trạng thái là 1
        // tin riêng, còn playNextTrack lại GỬI MỚI một tin "Đang phát" khác -> tin "Đang tải" bị bỏ
        // lại nguyên trạng. Nay lệnh /play & miplay gán tin trạng thái vào mq.nowPlayingMessage nên
        // nó được edit trực tiếp thành giao diện "Đang phát".
        await writeMusicPanel(guildId);
        if (isCurrentPlayback()) startProgressUpdater(guildId); // Không mở timer của lượt phát cũ.
        return { applied: isCurrentPlayback() };
    } catch (err) {
        if (!isCurrentPlayback()) return;
        const safeError = classifyMusicSourceError(err);
        console.error(`❌ [Music] Lỗi phát nhạc ở server ${guildId}:`, safeError.code);
        failPlayback(safeError.message);
        return;
    }
}

// 🧯 Xử lý bài phát LỖI có kiểm soát — chống "spam lỗi liên tục" khi nhiều bài liên tiếp cùng hỏng
// (VD hết hạn URL / 403 hàng loạt). Dùng bộ đếm consecutiveFailures làm CẦU DAO (circuit-breaker):
//   • Mỗi bài lỗi: tăng bộ đếm, gửi TỐI ĐA 1 thông báo cho tới ngưỡng.
//   • Chạm ngưỡng (5 bài liên tiếp): DỪNG hẳn thay vì tiếp tục nhảy bài vô hạn (chính là vòng lặp
//     spam lỗi khiến người dùng phải xóa kênh mới hết).
//   • Bài phát THÀNH CÔNG sẽ reset bộ đếm về 0 (xem playNextTrack).
const MAX_CONSECUTIVE_FAILURES = 5;
function retryYoutubeWithNewProxy(track) {
    if (!youtubeProxyRotator.rotatedWithin(20000) || (track.proxyRetries || 0) >= 2) return false;
    track.proxyRetries = (track.proxyRetries || 0) + 1;
    return true;
}
function handlePlaybackFailure(guildId, mq, failedTrack, shortErr, sourceCode) {
    if (!mq || mq.current !== failedTrack) return; // đã chuyển bài khác -> bỏ qua lỗi cũ
    // Phiên đã bị dừng/xoá (Dừng & Thoát, rời kênh, mất kết nối) -> lỗi tới muộn của phiên cũ
    // không được gửi thông báo hay chuyển bài nữa.
    if (musicQueues.get(guildId) !== mq) return;

    // 🔁 CHỐNG SPAM LỖI TRÙNG (nguyên nhân "Premature close" lặp lại hàng loạt):
    // MỘT lần phát hỏng có thể nhả lỗi từ NHIỀU nguồn gần như đồng thời — tiến trình yt-dlp thoát,
    // stream ffmpeg/PassThrough báo "Premature close", và AudioPlayer bắn sự kiện 'error'. Mỗi nguồn
    // đều gọi hàm này, mà lúc đó mq.current VẪN là bài lỗi -> guard ở trên KHÔNG chặn được -> gửi hàng
    // loạt thông báo "Lỗi phát nhạc" y hệt nhau (đúng ảnh người dùng gửi). Vì vậy chỉ cho phép xử lý
    // lỗi ĐÚNG MỘT LẦN cho mỗi "thế hệ phát" (playGeneration tăng mỗi lần playNextTrack chạy).
    if (mq.failureHandledGen === mq.playGeneration) return;
    mq.failureHandledGen = mq.playGeneration;

    const youtubeLimited = isYoutubeRequest(failedTrack?.url)
        && ['RATE_LIMITED', 'YOUTUBE_BOT_CHECK', 'YOUTUBE_BUSY'].includes(sourceCode);
    // YouTube chặn/giới hạn cả tiến trình (IP hosting). Với bài chọn nguồn Tự động,
    // phát cùng bài từ SoundCloud thay vì dừng cả hàng đợi tới hết cooldown.
    // Link YouTube hoặc nguồn YouTube chọn tường minh vẫn giữ đúng nguồn.
    // Bot vừa đổi sang IP proxy mới vì lỗi chặn này: thử lại đúng bài/mốc với IP mới (tối đa 2 lần/bài).
    if (youtubeLimited && retryYoutubeWithNewProxy(failedTrack)) {
        const resumeSec = getPlaybackSec(mq);
        mq.currentResource = null;
        killCurrentProcess(mq);
        try { mq.player.stop(); } catch { /* Player có thể đã dừng. */ }
        console.warn(`🔁 [Music] Thử lại "${failedTrack.title}" bằng IP proxy mới ở server ${guildId}.`);
        playNextTrack(guildId, { replayCurrent: true, expectedTrack: failedTrack, seekSec: resumeSec,
            effectKey: mq.effect || 'none' })
            .catch(error => console.error('❌ [Music] Lỗi thử lại YouTube bằng IP proxy mới:', classifyMusicSourceError(error).code));
        return;
    }
    if (youtubeLimited && failedTrack.requestedSource === 'auto' && failedTrack.allowSourceFallback === true
        && !failedTrack.scFallbackAttempted) {
        failedTrack.scFallbackAttempted = true;
        const generation = mq.playGeneration;
        // currentResource=null để Idle do stop() không tự chuyển bài khi đang tìm nguồn thay thế.
        mq.currentResource = null;
        killCurrentProcess(mq);
        try { mq.player.stop(); } catch { /* Player có thể đã dừng. */ }
        console.warn(`🔄 [Music] YouTube tạm chặn (${sourceCode}) -> tìm "${failedTrack.title}" trên SoundCloud ở server ${guildId}.`);
        Promise.resolve()
            .then(() => searchSoundcloud(buildSoundcloudFallbackQuery(failedTrack.title, failedTrack.author), {
                author: failedTrack.author, duration: failedTrack.duration, timeoutMs: 5500 }))
            .catch(() => null)
            .then(scTrack => {
                if (musicQueues.get(guildId) !== mq || mq.current !== failedTrack || mq.playGeneration !== generation) return;
                if (!scTrack?.url) {
                    // Không có bản thay thế: quay về nhánh tạm dừng YouTube bên dưới (đúng một lần).
                    mq.failureHandledGen = null;
                    return handlePlaybackFailure(guildId, mq, failedTrack, shortErr, sourceCode);
                }
                failedTrack.originalUrl ||= failedTrack.url;
                failedTrack.url = scTrack.url;
                failedTrack.source = 'SoundCloud';
                failedTrack.title = scTrack.title || failedTrack.title;
                failedTrack.duration = Number(scTrack.duration) || 0;
                failedTrack.thumbnail = scTrack.thumbnail || failedTrack.thumbnail;
                failedTrack.pendingSourceNotice = 'YouTube đang tạm giới hạn máy chủ phát nhạc';
                persistSession(guildId);
                return playNextTrack(guildId, { replayCurrent: true, expectedTrack: failedTrack, seekSec: 0,
                    effectKey: mq.effect || 'none', sourceDeadline: Date.now() + 12000 });
            })
            .catch(error => console.error('❌ [Music] Lỗi chuyển bài bị YouTube chặn sang SoundCloud:', classifyMusicSourceError(error).code));
        return;
    }
    if (youtubeLimited || sourceCode === 'AUTH_REQUIRED' || sourceCode === 'INVALID_COOKIES') {
        const cooldown = youtubeLimited && youtubeRequests.status();
        if (youtubeLimited) persistSession(guildId);
        mq.sourceBlocked = true;
        mq.current = null;
        mq.currentResource = null;
        mq.queue.unshift(failedTrack);
        killCurrentProcess(mq);
        mq.transitioning = false;
        try { mq.player.stop(); } catch { /* Player có thể đã dừng. */ }
        if (!youtubeLimited) musicStore.clearSession(guildId);
        const retry = cooldown ? `Có thể thử lại từ <t:${Math.ceil(cooldown.until / 1000)}:t> (<t:${Math.ceil(cooldown.until / 1000)}:R>).` : '';
        mq.textChannel?.send(buildMusicNoticePayload('Tạm dừng nguồn YouTube',
            [shortErr, retry, 'Mimi giữ bài và hàng đợi. Dùng `/play` để thử tiếp.'].filter(Boolean).join('\n'), 0xE74C3C)).catch(() => null);
        return;
    }

    mq.consecutiveFailures = (mq.consecutiveFailures || 0) + 1;

    // Chạm ngưỡng -> ngắt vòng lặp, dừng phát, KHÔNG spam thêm.
    if (mq.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        mq.sourceBlocked = true;
        mq.current = null;
        mq.currentResource = null;
        killCurrentProcess(mq);
        if (mq.textChannel) {
            mq.textChannel.send(buildMusicNoticePayload(
                'Đã tạm dừng vì lỗi liên tục',
                `Nhiều bài liên tiếp không phát được (đã thử **${mq.consecutiveFailures}** bài).\n> Có thể do mạng/nguồn tạm lỗi. Hàng đợi được giữ lại. Hãy thử lại sau bằng \`/play\`.`,
                0xE74C3C
            )).catch(() => null);
        }
        try { mq.player.stop(); } catch { /* bỏ qua */ }
        musicStore.clearSession(guildId);
        return;
    }

    // Chưa chạm ngưỡng -> báo 1 lần rồi chuyển bài kế tiếp.
    if (mq.textChannel) {
        mq.textChannel.send(buildMusicNoticePayload(
            'Không thể phát bài này',
            `Bài **${failedTrack.title}** gặp lỗi:\n> \`${shortErr}\`\n\nĐang **tự động chuyển** sang bài kế tiếp.`,
            0xE74C3C
        )).catch(() => null);
    }

    // ⚠️ BỎ HẲN bài lỗi trước khi chuyển: đặt mq.current = null để playNextTrack KHÔNG áp lặp
    // (loop 'track' vốn unshift lại mq.current -> nếu không xoá sẽ phát lại chính bài hỏng gây LẶP VÔ TẬN
    // bài lỗi). Đồng thời khiến mọi lỗi tới muộn của bài này rơi vào guard mq.current !== failedTrack.
    mq.current = null;
    mq.currentResource = null;

    // ⚠️ GỠ CỜ transitioning trước khi chuyển bài. Nếu bài lỗi ngay lúc đang Buffering (chưa từng vào
    // Playing — hay gặp trên đường ffmpeg/403), sự kiện Playing chưa fire nên cờ transitioning VẪN true.
    // Nếu để nguyên rồi gọi player.stop() -> Idle listener thấy transitioning=true -> return (bỏ qua) ->
    // hàng đợi TREO HẲN (đúng lỗi "đổi hiệu ứng/seek vào bài hỏng thì bot đứng im"). Vì vậy gỡ cờ rồi
    // gọi THẲNG playNextTrack (playNextTrack tự killCurrentProcess + bật lại cờ cho thế hệ mới).
    mq.transitioning = false;
    playNextTrack(guildId).catch(err => {
        console.error(`❌ [Music] Lỗi khi chuyển bài sau thất bại ở server ${guildId}:`, err?.message || err);
    });
}

// ⏭️ Bỏ qua bài đang phát (nút Bỏ qua, đủ phiếu vote-skip, tua quá cuối bài).
// Gọi THẲNG playNextTrack thay vì dựa vào sự kiện Idle của player: nếu bài đang trong cửa sổ tải
// (transitioning=true) thì Idle bị listener bỏ qua -> hàng đợi treo, còn tiến trình yt-dlp bị giết
// lại rơi vào nhánh lỗi -> gửi thông báo "Không thể phát bài này" giả và tăng consecutiveFailures
// (bấm bỏ qua nhanh 5 lần là cầu dao xoá sạch hàng đợi). playNextTrack tự tăng thế hệ phát +
// killCurrentProcess nên lỗi tới muộn của lượt cũ bị guard chặn.
function skipCurrentTrack(guildId) {
    const mq = musicQueues.get(guildId);
    if (!mq) return;
    mq.skipRequested = true; // để playNextTrack không lặp lại chính bài này khi Lặp: Bài
    mq.transitioning = false;
    playNextTrack(guildId).catch(err => {
        console.error(`❌ [Music] Lỗi khi bỏ qua bài ở server ${guildId}:`, err?.message || err);
    });
}

// Lấy music queue hiện có của server, hoặc tạo kết nối voice mới nếu chưa có.
// Dùng chung cho cả lệnh slash (/play) và lệnh prefix (miplay) để tránh lặp code.
// Trả về { mq } nếu thành công, hoặc { error } nếu thất bại (kèm nội dung lỗi để gửi cho user).
async function getOrCreateMusicQueue(guild, voiceChannel, textChannel) {
    let mq = musicQueues.get(guild.id);
    if (mq && mq.connection && mq.connection.state.status !== voiceLib.VoiceConnectionStatus.Destroyed) {
        // Bot đang phát nhạc ở MỘT kênh thoại khác với kênh của người vừa dùng lệnh
        if (mq.voiceChannelId !== voiceChannel.id) {
            const oldChannel = guild.channels.cache.get(mq.voiceChannelId);
            const stillHasListeners = oldChannel && oldChannel.members.filter(m => !m.user.bot).size > 0;

            if (stillHasListeners) {
                // Vẫn còn người đang nghe ở kênh cũ -> không thể tự ý chuyển kênh, báo rõ cho người dùng
                return { error: `❌ Bot đang phát nhạc ở kênh thoại ${oldChannel} — vui lòng vào kênh đó để thêm bài hát vào hàng đợi.` };
            }

            // Kênh cũ không còn ai nghe -> tự động chuyển bot sang kênh thoại mới rồi tiếp tục hàng đợi
            voiceLib.joinVoiceChannel({
                channelId: voiceChannel.id,
                guildId: guild.id,
                adapterCreator: guild.voiceAdapterCreator,
                selfDeaf: true
            });
            mq.voiceChannelId = voiceChannel.id;
            if (mq.textChannel) mq.textChannel.send(`🔀 Đã chuyển sang kênh thoại ${voiceChannel} theo yêu cầu mới.`).catch(() => null);
        }
        mq.sourceBlocked = false; // /play mới là lần thử lại chủ động.
        mq.textChannel = textChannel;
        return { mq };
    }

    const connection = voiceLib.joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: true
    });

    const player = voiceLib.createAudioPlayer({ behaviors: { noSubscriber: voiceLib.NoSubscriberBehavior.Pause, maxMissedFrames: 50 } });
    connection.subscribe(player);

    // Âm lượng mặc định lấy từ cấu hình server (nếu admin đã đặt qua /dj amluong), mặc định 100%.
    const djCfg = musicStore.getGuildConfig(guild.id);
    const startVolume = typeof djCfg.defaultVolume === 'number' ? djCfg.defaultVolume : 1;

    mq = {
        guildId: guild.id,
        connection, player,
        voiceChannelId: voiceChannel.id,
        textChannel,
        queue: [], current: null, currentResource: null, currentProcess: null, currentBuffer: null, currentPcmBuffer: null,
        volume: startVolume, loop: 'off', // âm lượng mặc định theo cấu hình server (xem playNextTrack)
        pendingReplay: false,   // cờ báo lần playNextTrack tới là "phát lại để đổi âm lượng", không phải chuyển bài
        nowPlayingMessage: null, idleTimeout: null,
        ownerId: null,          // ID người mở panel nhạc — chỉ người này được thao tác các nút
        progressTimer: null,    // setInterval cập nhật thanh tiến trình LIVE
        currentFfmpeg: null,    // tiến trình ffmpeg khi seek/hiệu ứng (để kill khi chuyển bài)
        effect: 'none',         // hiệu ứng âm thanh đang áp (xem AUDIO_EFFECTS)
        seekBase: 0,            // giây đã tua tới của bài hiện tại (progress = seekBase + playbackDuration)
        autoplay: false,        // autoplay radio khi hết hàng đợi
        stay247: false,         // ở lại kênh 24/7, không auto-leave
        skipVotes: new Set(),   // ID người đã bỏ phiếu bỏ qua bài hiện tại (reset mỗi khi chuyển bài)
        lastSeed: null,         // track gốc để tạo radio khi autoplay (bài người dùng phát gần nhất)
        playedUrls: new Set(),  // url đã phát trong phiên — tránh autoplay lặp vòng tròn
        starting: false,        // đang chờ gọi playNextTrack cho bài đầu — chặn 2 lệnh phát cùng lúc ghi đè nhau
        consecutiveFailures: 0, // bộ đếm bài lỗi liên tiếp (cầu dao chống spam lỗi — xem handlePlaybackFailure)
        failureHandledGen: -1   // "thế hệ phát" gần nhất đã xử lý lỗi — chống spam lỗi trùng (Premature close)
    };
    musicQueues.set(guild.id, mq);

    player.on(voiceLib.AudioPlayerStatus.Idle, (oldState) => {
        const m = musicQueues.get(guild.id);
        if (m !== mq || m.player !== player || !m.current || !m.currentResource || oldState?.resource !== m.currentResource) return;
        if (m.onPlaybackEnd) { m.onPlaybackEnd(); return; }
        if (m.transitioning) {
            m.onPlaybackFailure?.('Luồng âm thanh kết thúc trước khi phát được.');
            return;
        }
        playNextTrack(guild.id).catch(err => console.error('[Music] Lỗi chuyển bài:', err?.message));
    });
    player.on('error', (err) => {
        const m = musicQueues.get(guild.id);
        if (m !== mq || m.player !== player || !m.current || !m.currentResource || err.resource !== m.currentResource) return;
        const safeError = classifyMusicSourceError(err);
        console.error(`❌ [Music] Player error ở server ${guild.id}:`, safeError.code);
        if (m.onPlaybackFailure) m.onPlaybackFailure(safeError.message);
        else {
            handlePlaybackFailure(guild.id, m, m.current, safeError.message);
        }
    });
    connection.on(voiceLib.VoiceConnectionStatus.Disconnected, async () => {
        try {
            await Promise.race([
                voiceLib.entersState(connection, voiceLib.VoiceConnectionStatus.Signalling, 5000),
                voiceLib.entersState(connection, voiceLib.VoiceConnectionStatus.Connecting, 5000),
            ]);
        } catch {
            // ⚠️ Dọn TRIỆT ĐỂ trước khi xoá mq — nếu không sẽ RÒ RỈ: tiến trình yt-dlp/ffmpeg con tiếp tục
            // chạy (orphan), và progressTimer (setInterval 7s) chạy mãi vì sau musicQueues.delete thì
            // stopProgressUpdater không còn tham chiếu tới timer để clear. Mỗi lần bị disconnect lại tích thêm.
            const m = musicQueues.get(guild.id);
            if (m !== mq || m.connection !== connection) return;
            if (m) {
                m.playGeneration = (m.playGeneration || 0) + 1; // vô hiệu hoá lượt playNextTrack đang chờ tải
                if (m.idleTimeout) { try { clearTimeout(m.idleTimeout); } catch { /* bỏ qua */ } }
                try { killCurrentProcess(m); } catch { /* bỏ qua */ }
                try { m.player.stop(); } catch { /* bỏ qua */ }
            }
            try { connection.destroy(); } catch { /* có thể đã destroy */ }
            musicQueues.delete(guild.id);
            musicStore.clearSession(guild.id);
        }
    });

    try {
        await voiceLib.entersState(connection, voiceLib.VoiceConnectionStatus.Ready, 15000);
    } catch (err) {
        if (musicQueues.get(guild.id) !== mq || mq.connection !== connection) return { error: 'Phiên nhạc đã thay đổi.' };
        connection.destroy();
        musicQueues.delete(guild.id);
        musicStore.clearSession(guild.id);
        return { error: '❌ Không thể kết nối vào kênh thoại (quá thời gian chờ).' };
    }

    return { mq };
}

// 🛑 Dừng phát nhạc và ngắt kết nối kênh thoại an toàn
function stopAndLeaveVoice(guildId) {
    const m = musicQueues.get(guildId);
    if (m) {
        m.playGeneration = (m.playGeneration || 0) + 1;
        if (m.idleTimeout) { try { clearTimeout(m.idleTimeout); } catch {} }
        if (m.emptyChannelTimeout) { try { clearTimeout(m.emptyChannelTimeout); } catch {} }
        try { stopProgressUpdater(m); } catch {}
        try { killCurrentProcess(m); } catch {}
        try { m.player?.stop(); } catch {}
        try {
            if (m.connection && m.connection.state.status !== voiceLib.VoiceConnectionStatus.Destroyed) {
                m.connection.destroy();
            }
        } catch {}
        musicQueues.delete(guildId);
    }
    musicStore.clearSession(guildId);
    
    try {
        const conn = voiceLib.getVoiceConnection(guildId);
        if (conn && conn.state.status !== voiceLib.VoiceConnectionStatus.Destroyed) {
            conn.destroy();
        }
    } catch {}
    return true;
}

// -----------------------------------------------------------------
// 🔊 HỆ THỐNG ĐỌC TIN NHẮN (TTS) — phát tuần tự trong kênh thoại
// -----------------------------------------------------------------
const TTS_MAX_LEN = 500;      // Giới hạn ký tự mỗi tin để tránh spam / đọc quá dài
const TTS_IDLE_MS = 120000;   // Tự rời kênh sau 2 phút không có tin mới

// Chuẩn hóa nội dung tin nhắn thành text đọc được: bỏ link, chuyển mention thành tên,
// bỏ custom emoji, gộp khoảng trắng. Trả về '' nếu không có gì để đọc.
function sanitizeTtsText(message) {
    let text = message.content || '';
    // Thay mention người dùng bằng displayName
    text = text.replace(/<@!?(\d+)>/g, (_, id) => {
        const m = message.guild?.members?.cache?.get(id);
        return m ? m.displayName : 'ai đó';
    });
    // Thay mention kênh / role
    text = text.replace(/<#(\d+)>/g, 'một kênh').replace(/<@&(\d+)>/g, 'một vai trò');
    // Bỏ custom emoji <:name:id> / <a:name:id> -> đọc tên emoji
    text = text.replace(/<a?:(\w+):\d+>/g, '$1');
    // Bỏ link http/https
    text = text.replace(/https?:\/\/\S+/gi, '');
    // Gộp khoảng trắng
    text = text.replace(/\s+/g, ' ').trim();
    return text.slice(0, TTS_MAX_LEN);
}

// Lấy hàng đợi TTS hiện có hoặc tạo kết nối voice mới cho server.
// Trả về { tq } hoặc { error }.
async function getOrCreateTtsQueue(guild, voiceChannel) {
    let tq = ttsQueues.get(guild.id);
    if (tq && tq.connection && tq.connection.state.status !== voiceLib.VoiceConnectionStatus.Destroyed) {
        // Nếu người dùng ở kênh thoại khác kênh bot đang đứng -> chuyển bot sang (nếu kênh cũ trống)
        if (tq.voiceChannelId !== voiceChannel.id) {
            const oldChannel = guild.channels.cache.get(tq.voiceChannelId);
            const stillHasListeners = oldChannel && oldChannel.members.filter(m => !m.user.bot).size > 0;
            if (!stillHasListeners) {
                voiceLib.joinVoiceChannel({
                    channelId: voiceChannel.id,
                    guildId: guild.id,
                    adapterCreator: guild.voiceAdapterCreator,
                    selfDeaf: true
                });
                tq.voiceChannelId = voiceChannel.id;
            }
        }
        return { tq };
    }

    const connection = voiceLib.joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: true
    });

    const player = voiceLib.createAudioPlayer({ behaviors: { noSubscriber: voiceLib.NoSubscriberBehavior.Pause } });
    connection.subscribe(player);

    tq = {
        connection, player,
        voiceChannelId: voiceChannel.id,
        queue: [],        // mảng các mảng base64 (mỗi tin = 1 hoặc nhiều đoạn)
        speaking: false,
        idleTimeout: null
    };
    ttsQueues.set(guild.id, tq);

    player.on(voiceLib.AudioPlayerStatus.Idle, () => playNextTtsChunk(guild.id));
    player.on('error', (err) => {
        console.error(`❌ [TTS] Player error ở server ${guild.id}:`, err.message);
        playNextTtsChunk(guild.id);
    });
    connection.on(voiceLib.VoiceConnectionStatus.Disconnected, async () => {
        try {
            await Promise.race([
                voiceLib.entersState(connection, voiceLib.VoiceConnectionStatus.Signalling, 5000),
                voiceLib.entersState(connection, voiceLib.VoiceConnectionStatus.Connecting, 5000),
            ]);
        } catch {
            try { connection.destroy(); } catch {}
            ttsQueues.delete(guild.id);
        }
    });

    try {
        await voiceLib.entersState(connection, voiceLib.VoiceConnectionStatus.Ready, 15000);
    } catch (err) {
        try { connection.destroy(); } catch {}
        ttsQueues.delete(guild.id);
        return { error: '❌ Không thể kết nối vào kênh thoại (quá thời gian chờ).' };
    }

    return { tq };
}

// Phát đoạn TTS tiếp theo trong hàng đợi. Mỗi phần tử queue là 1 đoạn base64 MP3.
function playNextTtsChunk(guildId) {
    const tq = ttsQueues.get(guildId);
    if (!tq) return;

    const nextB64 = tq.queue.shift();
    if (!nextB64) {
        // Hết hàng đợi -> hẹn giờ tự rời kênh nếu không có tin mới
        tq.speaking = false;
        if (tq.idleTimeout) clearTimeout(tq.idleTimeout);
        tq.idleTimeout = setTimeout(() => {
            const t = ttsQueues.get(guildId);
            if (t && t.queue.length === 0) {
                try { t.connection.destroy(); } catch {}
                ttsQueues.delete(guildId);
            }
        }, TTS_IDLE_MS);
        return;
    }

    if (tq.idleTimeout) { clearTimeout(tq.idleTimeout); tq.idleTimeout = null; }
    tq.speaking = true;

    try {
        const buffer = Buffer.from(nextB64, 'base64');
        const stream = Readable.from(buffer);
        const resource = voiceLib.createAudioResource(stream, { inputType: voiceLib.StreamType.Arbitrary });
        tq.player.play(resource);
    } catch (err) {
        console.error(`❌ [TTS] Lỗi phát đoạn ở server ${guildId}:`, err.message);
        // Bỏ qua đoạn lỗi, thử đoạn kế tiếp
        playNextTtsChunk(guildId);
    }
}

// Đưa một tin nhắn vào hàng đợi TTS: tạo base64 (tự cắt <=200 ký tự/đoạn) rồi phát.
async function enqueueTts(guild, voiceChannel, text) {
    const { tq, error } = await getOrCreateTtsQueue(guild, voiceChannel);
    if (error) return { error };

    let chunks;
    try {
        // getAllAudioBase64 tự cắt text dài thành nhiều đoạn <=200 ký tự
        const results = await googleTTS.getAllAudioBase64(text, {
            lang: 'vi',
            slow: false,
            splitPunct: ',.?!;:'
        });
        chunks = results.map(r => r.base64);
    } catch (err) {
        console.error(`❌ [TTS] Lỗi tạo giọng đọc ở server ${guild.id}:`, err.message);
        return { error: '❌ Không thể tạo giọng đọc cho tin nhắn này.' };
    }

    if (!chunks || chunks.length === 0) return { error: '❌ Không có nội dung để đọc.' };

    tq.queue.push(...chunks);
    // Nếu chưa đang nói thì bắt đầu phát ngay
    if (!tq.speaking && tq.player.state.status !== voiceLib.AudioPlayerStatus.Playing) {
        playNextTtsChunk(guild.id);
    }
    return { ok: true };
}

client.on('voiceStateUpdate', (oldState, newState) => {
    const guild = newState?.guild || oldState.guild;
    const guildId = guild.id;
    const mq = musicQueues.get(guildId);
    const tq = ttsQueues.get(guildId);

    // 🤖 CHÍNH BOT bị kéo (move) sang kênh khác: VoiceConnection tự đi theo nên nhạc vẫn phát, nhưng
    // voiceChannelId lưu trong phiên sẽ trỏ kênh CŨ -> auto-leave bên dưới, gate "Sai kênh thoại" và
    // đếm người nghe (vote-skip) đều tính nhầm kênh. Đồng bộ lại ngay tại đây.
    if (client.user && oldState.id === client.user.id) {
        const botChannelId = newState?.channelId || null;
        if (botChannelId) {
            if (mq) mq.voiceChannelId = botChannelId;
            if (tq) tq.voiceChannelId = botChannelId;
        }
    }

    // 🎵 NHẠC: rời kênh khi không còn ai nghe
    if (mq) {

        const vc = guild.channels.cache.get(mq.voiceChannelId);
        // stay247 bật -> ở lại kênh dù không còn ai nghe (chế độ 24/7)
        if (vc && !mq.stay247 && vc.members.filter(m => !m.user.bot).size === 0) {
            if (mq.idleTimeout) clearTimeout(mq.idleTimeout);
            mq.playGeneration = (mq.playGeneration || 0) + 1; // vô hiệu hoá lượt playNextTrack đang chờ tải
            killCurrentProcess(mq);
            mq.player.stop();
            try { mq.connection.destroy(); } catch {}
            musicQueues.delete(guildId);
            musicStore.clearSession(guildId);
            if (mq.textChannel) mq.textChannel.send('👋 Đã rời kênh thoại do không còn ai nghe nhạc.').catch(() => null);
        }
    }

    // 🔊 TTS: rời kênh khi không còn ai trong kênh đọc tin
    if (tq) {
        const tvc = guild.channels.cache.get(tq.voiceChannelId);
        if (tvc && tvc.members.filter(m => !m.user.bot).size === 0) {
            if (tq.idleTimeout) clearTimeout(tq.idleTimeout);
            try { tq.player.stop(); } catch {}
            try { tq.connection.destroy(); } catch {}
            ttsQueues.delete(guildId);
        }
    }
});

// -----------------------------------------------------------------
// 🔊 HỆ THỐNG VOICE ROOM TỰ ĐỘNG (Join-to-Create)
// - Vào kênh "trigger" → tự tạo phòng riêng mang tên mình rồi đẩy vào đó
// - Phòng riêng tự xóa khi không còn ai bên trong
// -----------------------------------------------------------------
function cleanupEmptyVoiceRoom(guild, gConfig, voiceChannel) {
    if (!voiceChannel || voiceChannel.type !== ChannelType.GuildVoice) return;
    const humanMembers = voiceChannel.members.filter(m => !m.user.bot);
    if (humanMembers.size > 0) return;
    voiceChannel.delete().catch(() => null);
    if (gConfig.voiceRooms && gConfig.voiceRooms[voiceChannel.id]) {
        delete gConfig.voiceRooms[voiceChannel.id];
        saveConfig();
    }
}

client.on('channelDelete', (channel) => {
    unregisterCreatedChannel(channel.id);
    // Kênh ticket có thể bị admin xóa tay: phải tự dọn hẹn giờ, nếu không entry nằm lại trong Map vĩnh viễn
    if (ticketTimeouts.has(channel.id)) {
        clearTimeout(ticketTimeouts.get(channel.id));
        ticketTimeouts.delete(channel.id);
    }
});

client.on('voiceStateUpdate', async (oldState, newState) => {
    try {
        const guild = newState.guild || oldState.guild;
        const gConfig = getGuildConfig(guild.id);
        if (!gConfig.voiceRooms) gConfig.voiceRooms = {};

        // 1) Người dùng vào kênh kích hoạt → Tạo phòng riêng và đẩy họ vào
        // Bắt buộc so sánh oldState/newState: voiceStateUpdate còn bắn cho self-mute/deafen/camera/stream.
        // Nếu bot thiếu quyền Move Members, người dùng KẸT trong kênh kích hoạt -> mỗi lần họ bấm mute
        // lại tạo + xoá một kênh mới (spam API và nhật ký kiểm duyệt).
        if (gConfig.isVoiceRoomSetup && newState.channelId && newState.channelId === gConfig.voiceRoomTriggerId
            && oldState.channelId !== newState.channelId) {
            const member = newState.member;
            if (!member || member.user.bot) return;

            const category = gConfig.voiceRoomCategoryId ? guild.channels.cache.get(gConfig.voiceRoomCategoryId) : null;
            const roomName = `🔊 Phòng của ${member.displayName}`.slice(0, 100);

            const newRoom = await guild.channels.create({
                name: roomName,
                type: ChannelType.GuildVoice,
                parent: category ? category.id : undefined,
                userLimit: 0, // Mặc định không giới hạn thành viên
                permissionOverwrites: [
                    {
                        id: member.id,
                        allow: [
                            PermissionFlagsBits.ManageChannels, PermissionFlagsBits.MoveMembers,
                            PermissionFlagsBits.MuteMembers, PermissionFlagsBits.DeafenMembers,
                            PermissionFlagsBits.Connect, PermissionFlagsBits.ViewChannel
                        ]
                    }
                ]
            }).catch(() => null);

            if (!newRoom) return;

            gConfig.voiceRooms[newRoom.id] = member.id;
            saveConfig();
            registerCreatedChannel(newRoom.id, guild.id);

            const moved = await member.voice.setChannel(newRoom).catch(() => null);
            if (!moved) {
                console.warn(`⚠️ [VoiceRoom] Không thể chuyển ${member.user.tag} vào phòng riêng ở server ${guild.id} — bot có thể thiếu quyền "Di chuyển thành viên" (Move Members).`);
                delete gConfig.voiceRooms[newRoom.id];
                saveConfig();
                await newRoom.delete().catch(() => null);
            }
            return;
        }

        // 2) Người dùng rời khỏi 1 phòng riêng → Xóa phòng nếu đã trống
        if (oldState.channelId && oldState.channelId !== gConfig.voiceRoomTriggerId) {
            const oldChannel = oldState.channel || guild.channels.cache.get(oldState.channelId);
            if (!oldChannel || oldChannel.type !== ChannelType.GuildVoice) return;
            if (!gConfig.voiceRoomCategoryId || oldChannel.parentId !== gConfig.voiceRoomCategoryId) return;
            if (!(oldChannel.id in gConfig.voiceRooms)) return; // Không phải phòng riêng do hệ thống tạo
            cleanupEmptyVoiceRoom(guild, gConfig, oldChannel);
        }
    } catch (err) {
        console.error('❌ [VoiceRoom] Lỗi xử lý voiceStateUpdate:', err);
    }
});

// -----------------------------------------------------------------
// 📢 THÔNG BÁO CẬP NHẬT — Components V2 + markdown Discord
// Đổi UPDATE_VERSION mỗi khi có bản cập nhật mới cần thông báo.
// Bot chỉ đăng 1 lần cho mỗi version (lưu ở config.lastUpdateAnnounced).
// -----------------------------------------------------------------
const UPDATE_CHANNEL_ID = '1527814721053655092';
const UPDATE_VERSION = '2026.07.22';

async function postUpdateAnnouncement() {
    if (config.lastUpdateAnnounced === UPDATE_VERSION) return; // Đã đăng bản này rồi

    const channel = await client.channels.fetch(UPDATE_CHANNEL_ID).catch(() => null);
    if (!channel || !channel.isTextBased?.()) {
        console.warn(`⚠️ [Update] Không tìm thấy kênh thông báo ${UPDATE_CHANNEL_ID} hoặc không phải kênh text.`);
        return;
    }

    const container = new ContainerBuilder()
        .setAccentColor(0x2ECC71)
        .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
                `# MimiBot Cập Nhật Mới\n` +
                `-# Phiên bản \`${UPDATE_VERSION}\``
            )
        )
        .addSeparatorComponents(
            new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Large).setDivider(true)
        )
        .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
                `## Ra mắt Website & Dashboard\n` +
                `- Mimi giờ đã có **trang web riêng**: xem tính năng, bảng lệnh và trạng thái bot theo thời gian thực\n` +
                `- **Dashboard đăng nhập bằng Discord**: quản trị viên xem và điều khiển trình phát nhạc của server ngay trên web\n` +
                `- Số liệu trên web lấy **trực tiếp từ bot**, không phải con số dựng sẵn`
            )
        )
        .addSeparatorComponents(
            new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true)
        )
        .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
                `## Kết nối web ↔ bot an toàn\n` +
                `> Web và bot nói chuyện qua **kênh nội bộ có xác thực token** — không mở cổng lung tung.\n` +
                `- Nhạc, hàng chờ, chỉnh âm lượng trên web đồng bộ với Discord`
            )
        )
        .addSeparatorComponents(
            new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true)
        )
        .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
                `## Máy chủ hỗ trợ mới\n` +
                `- Link máy chủ hỗ trợ đã đổi thành ${SUPPORT_LINK}\n` +
                `- Mọi nút bấm và embed của bot đều đã cập nhật sang link mới`
            )
        )
        .addSeparatorComponents(
            new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Large).setDivider(true)
        )
        .addTextDisplayComponents(
            new TextDisplayBuilder().setContent(
                `-# Cảm ơn bạn đã sử dụng MimiBot. Mọi góp ý xin gửi về [máy chủ hỗ trợ](${SUPPORT_LINK})`
            )
        );

    const sent = await channel.send({
        components: [container], flags: MessageFlags.IsComponentsV2
    }).catch(err => {
        console.error('❌ [Update] Không gửi được thông báo cập nhật:', err.message);
        return null;
    });

    if (sent) {
        config.lastUpdateAnnounced = UPDATE_VERSION;
        saveConfig();
        console.log(`📢 [Update] Đã đăng thông báo cập nhật ${UPDATE_VERSION} vào kênh ${UPDATE_CHANNEL_ID}.`);
    }
}

function rememberPetAlertTarget(pet, source) {
    if (!pet || !source) return false;
    const guildId = source.guild?.id || source.guildId || null;
    const channelId = source.channel?.id || source.channelId || null;
    if (!guildId && !channelId) return false;
    const changed = pet.alertGuildId !== guildId || pet.alertChannelId !== channelId;
    pet.alertGuildId = guildId;
    pet.alertChannelId = channelId;
    return changed;
}

async function sendPetLifecycleNotice(userId, pet, text) {
    const content = `<@${userId}> ${text}`;
    const guild = pet?.alertGuildId ? client.guilds.cache.get(pet.alertGuildId) : null;
    const channel = guild?.channels?.cache?.get(pet.alertChannelId);
    if (channel?.isTextBased?.()) {
        const sent = await channel.send({ content, allowedMentions: { parse: [], users: [userId] } }).then(() => true).catch(() => false);
        if (sent) return true;
    }
    const user = await client.users.fetch(userId).catch(() => null);
    if (user) return user.send({ content: text }).then(() => true).catch(() => false);
    return false;
}

// -----------------------------------------------------------------
// 🚀 ĐỒNG BỘ LỆNH SLASH COMMANDS
// -----------------------------------------------------------------
client.once('clientReady', async () => {
    antiRaid.initAntiRaid(client);
    cleanupOrphanedMusicFragments();

    // Auto unban interval
    setInterval(() => {
        let changed = false;
        const now = Date.now();
        for (const userId in economyData) {
            const uData = economyData[userId];
            if (uData && uData.minigameBan && uData.minigameBan.banned && uData.minigameBan.expiresAt) {
                if (now > uData.minigameBan.expiresAt) {
                    const banGuildId = uData.minigameBan.guildId || null;
                    delete uData.minigameBan;
                    changed = true;
                    sendMinigameBanNotice(userId, false, '', client.user, 'Hệ thống Mimi', null, null, banGuildId).catch(() => null);
                }
            }
        }
        if (changed) saveEconomy();
    }, 60000).unref();

    // 🐾 Pet decay interval - giảm độ no & vui vẻ theo thời gian (100% → 0% trong 12 giờ)
    // Cảnh báo chỉ phát một lần ở mốc 20% và một lần ở mốc 10%.
    setInterval(async () => {
        let changed = false;
        const now = Date.now();

        for (const userId in economyData) {
            const uData = economyData[userId];
            if (!uData || !uData.pet) continue;
            const pet = uData.pet;
            if (!pet.lastFedAt) {
                // Pet cũ chưa có mốc cho ăn. Khởi tạo từ lần scheduler đầu tiên
                // để không xóa nhầm dữ liệu cũ khi nâng cấp.
                pet.lastFedAt = now;
                changed = true;
            }
            if (pet.warningLevel === undefined || pet.warningLevel === null) {
                // Pet cũ chưa có mốc cảnh báo sẽ được xử lý như chưa gửi cảnh báo.
                // Vòng lặp hiện tại sẽ gửi đúng mốc đang chạm rồi lưu lại để không lặp.
                pet.warningLevel = 0;
                changed = true;
            }

            if (now - pet.lastFedAt >= 2 * 24 * 60 * 60 * 1000) {
                const penalty = 10_000_000;
                const deducted = Math.min(Math.max(Number(uData.balance) || 0, 0), penalty);
                uData.balance = Math.max(0, (Number(uData.balance) || 0) - penalty);
                addTransaction(userId, 'out', deducted, 'Thu hồi phạt do bỏ đói pet 2 ngày');
                const oldPet = { ...pet };
                delete uData.pet;
                if (uData.cooldowns) delete uData.cooldowns.pet_play;
                changed = true;
                await sendPetLifecycleNotice(userId, oldPet,
                    `🚨 **${oldPet.emoji || '🐾'} ${oldPet.name || 'Thú cưng'} đã bị xóa** vì bạn không cho ăn trong 2 ngày. Hệ thống đã thu hồi **${deducted.toLocaleString()} xu** (mức phạt tối đa 10,000,000 xu).`);
                continue;
            }

            const decayed = applyPetDecayRealtime(pet, now);
            if (decayed) changed = true;
            const stage = Math.min(Number(pet.hunger) || 0, Number(pet.happiness) || 0) <= 10 ? 10
                : Math.min(Number(pet.hunger) || 0, Number(pet.happiness) || 0) <= 20 ? 20 : 0;
            if (stage === 0 && pet.warningLevel !== 0) {
                pet.warningLevel = 0;
                changed = true;
            } else if (stage > 0 && stage !== pet.warningLevel) {
                pet.warningLevel = stage;
                changed = true;
                const hungerText = pet.hunger <= stage ? `🔴 **Độ no:** ${pet.hunger}/100` : `🟡 **Độ no:** ${pet.hunger}/100`;
                const happyText = pet.happiness <= stage ? `🔴 **Vui vẻ:** ${pet.happiness}/100` : `🟡 **Vui vẻ:** ${pet.happiness}/100`;
                const warningText = `⚠️ **CẢNH BÁO THÚ CƯNG — MỐC ${stage}%**\n\n` +
                    `${pet.emoji || '🐾'} **${pet.name || 'Thú cưng'}** đang cần được chăm sóc.\n` +
                    `${hungerText}\n${happyText}\n\n` +
                    `Hãy dùng lệnh \`mipet\` để cho ăn và chơi cùng nhé!`;
                await sendPetLifecycleNotice(userId, pet, warningText);
            }
        }
        if (changed) saveEconomy();
    }, 10 * 60 * 1000).unref(); // Chạy mỗi 10 phút

    // Cấp emoji ứng dụng chạy nền; UI thiếu emoji dùng chữ tới khi bộ biểu cảm sẵn sàng.
    startAppEmojiProvisioning().catch(() => console.warn('🎨 Không hoàn tất nạp emoji ứng dụng; giao diện tiếp tục bằng chữ.'));
    // Nâng mẫu ticket đã gửi chỉ khi bộ emoji đầy đủ; không dựng lại kênh/ticket khách.
    startAppEmojiProvisioning().then(async coverage => {
        if (!coverage.complete) return;
        for (const guild of client.guilds.cache.values()) {
            const channel = guild.channels.cache.get(getGuildConfig(guild.id).ticketControlChannelId);
            if (!channel) continue;
            try {
                const count = await refreshDefaultTicketPanels(channel, client.user.id);
                if (count) console.info(`[TicketUI] Đã cập nhật ${count} mẫu ticket ở server ${guild.id}.`);
            } catch { console.warn(`[TicketUI] Chưa cập nhật mẫu ticket ở server ${guild.id}; kiểm tra quyền đọc/sửa tin.`); }
        }
    }).catch(() => null);
    await syncChannels();

    // 🔌 Khởi động Internal API cho website (chỉ chạy nếu đã đặt MIMI_API_TOKEN)
    try {
        startInternalApi({
            client,
            config,
            getGuildConfig,
            saveConfig,
            musicQueues,
            voiceLib,
            killCurrentProcess,
            persistSession,
            skipCurrentTrack,
            stopAndLeaveVoice,
            logger: console,
            broadcastUpdateAnnouncement,
            cleanupDuplicateAnnouncements,
            homeGuildId: HOME_GUILD_ID,
            getYoutubePoStatus
        });
    } catch (e) {
        console.error('❌ [InternalAPI] Không khởi động được:', e?.message);
    }

    // 🔄 Khôi phục các phiên phát nhạc đang dở (session-restore độc quyền)
    restoreMusicSessions().catch(e => console.error('❌ [Music] restoreMusicSessions lỗi:', e?.message));

    // Restart chỉ nạp mã và phục hồi phiên; đăng/xóa thông báo dùng lệnh quản trị tường minh.

    const activities = [
        { name: 'Danh Sách Lương', type: 0 }, 
        { name: 'Danh Sách Nhân Sự', type: 2 }, 
        { name: 'Danh Sách Chấm Công', type: 3 }  
    ];
    let activityIndex = 0;

    client.user.setActivity(activities[activityIndex].name, { type: activities[activityIndex].type });
    setInterval(() => {
        activityIndex = (activityIndex + 1) % activities.length;
        client.user.setActivity(activities[activityIndex].name, { type: activities[activityIndex].type });
    }, 15000);

    const commands = [
        new SlashCommandBuilder()
            .setName('nhiemvu')
            .setDescription('Xem hoặc nhận thưởng nhiệm vụ ngẫu nhiên hằng ngày')
            .addStringOption(o => o.setName('hanh_dong').setDescription('Để trống để xem, chọn nhận để lấy thưởng khi đã hoàn thành')
                .addChoices({ name: 'Xem nhiệm vụ', value: 'xem' }, { name: 'Nhận thưởng', value: 'nhan' })),
        new SlashCommandBuilder()
            .setName('lichsugiaodich')
            .setDescription('Xem lịch sử biến động số dư (Give, Bán đồ, v.v.)')
            .addUserOption(o => o.setName('nguoi_dung').setDescription('Xem của người khác (Chỉ Admin)').setRequired(false)),
        new SlashCommandBuilder()
            .setName('checkclone')
            .setDescription('Kiểm tra thông tin tài khoản (Chống clone/rửa tiền)')
            .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
            .addUserOption(o => o.setName('nguoi_dung').setDescription('Người dùng cần kiểm tra').setRequired(true)),
        new SlashCommandBuilder()
            .setName('addrole')
            .setDescription('Thêm vai trò cho người dùng (chọn menu hoặc nhập tên)')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
            .addUserOption(o => o.setName('nguoi_dung').setDescription('Người dùng cần thêm vai trò').setRequired(true))
            .addRoleOption(o => o.setName('vai_tro').setDescription('Chọn vai trò từ menu (ưu tiên)').setRequired(false))
            .addStringOption(o => o.setName('ten_vai_tro').setDescription('Nhập tên vai trò bằng text nếu không chọn từ menu').setRequired(false)),
        new SlashCommandBuilder()
            .setName('removerole')
            .setDescription('Gỡ vai trò của người dùng (chọn menu hoặc nhập tên)')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
            .addUserOption(o => o.setName('nguoi_dung').setDescription('Người dùng cần gỡ vai trò').setRequired(true))
            .addRoleOption(o => o.setName('vai_tro').setDescription('Chọn vai trò từ menu (ưu tiên)').setRequired(false))
            .addStringOption(o => o.setName('ten_vai_tro').setDescription('Nhập tên vai trò bằng text nếu không chọn từ menu').setRequired(false)),
        new SlashCommandBuilder()
            .setName('level')
            .setDescription('Xem cấp độ Chat hoặc Voice riêng trong máy chủ')
            .addUserOption(o => o.setName('nguoi_dung').setDescription('Người dùng cần xem (để trống = xem của bạn)').setRequired(false))
            .addStringOption(o => o.setName('loai').setDescription('Chọn bảng cấp độ').addChoices({ name: 'Chat', value: 'chat' }, { name: 'Voice', value: 'voice' })),
        new SlashCommandBuilder()
            .setName('leaderboard')
            .setDescription('Top 10 cấp độ Chat hoặc Voice của máy chủ')
            .addStringOption(o => o.setName('loai').setDescription('Chọn bảng xếp hạng').addChoices({ name: 'Chat', value: 'chat' }, { name: 'Voice', value: 'voice' }))
            .addStringOption(o => o.setName('ky').setDescription('Kỳ xếp hạng').addChoices({ name: 'Tổng EXP', value: 'tong' }, { name: 'Tháng này', value: 'thang' }, { name: 'Tháng trước', value: 'truoc' })),
        new SlashCommandBuilder()
            .setName('toplv')
            .setDescription('Kiểm tra top level trong máy chủ')
            .addStringOption(o => o.setName('loai').setDescription('Chọn bảng xếp hạng').addChoices({ name: 'Chat', value: 'chat' }, { name: 'Voice', value: 'voice' }))
            .addStringOption(o => o.setName('ky').setDescription('Kỳ xếp hạng').addChoices({ name: 'Tổng EXP', value: 'tong' }, { name: 'Tháng này', value: 'thang' }, { name: 'Tháng trước', value: 'truoc' })),
        new SlashCommandBuilder()
            .setName('levelsetup')
            .setDescription('Cấu hình Level Chat và Voice độc lập trong máy chủ')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addSubcommand(s => s.setName('toggle').setDescription('Bật/Tắt hệ thống level chat'))
            .addSubcommand(s => s.setName('kenh').setDescription('Đặt kênh thông báo khi lên cấp')
                .addChannelOption(o => o.setName('kenh').setDescription('Kênh thông báo lên cấp').setRequired(false)))
            .addSubcommand(s => s.setName('multiplier').setDescription('Nhân EXP nhận được')
                .addNumberOption(o => o.setName('he_so').setDescription('Hệ số nhân EXP (1.5 = 1.5x EXP)').setMinValue(0.1).setMaxValue(5).setRequired(true)))
            .addSubcommand(s => s.setName('voice').setDescription('Bật/Tắt Level treo Voice, không tính bot hoặc AFK')
                .addBooleanOption(o => o.setName('bat').setDescription('Bật hay tắt; để trống để chuyển trạng thái')))
            .addSubcommand(s => s.setName('voicekenh').setDescription('Chọn kênh thông báo lên cấp Voice; bỏ trống để tắt')
                .addChannelOption(o => o.setName('kenh').setDescription('Kênh thông báo').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)))
            .addSubcommand(s => s.setName('voicemultiplier').setDescription('Hệ số EXP Voice riêng')
                .addNumberOption(o => o.setName('he_so').setDescription('Hệ số nhân 20 EXP/phút').setMinValue(0.1).setMaxValue(5).setRequired(true)))
            .addSubcommand(s => s.setName('thang').setDescription('Bật top tháng, tự tạo và chuyển 3 role Chat hoặc Voice')
                .addStringOption(o => o.setName('loai').setDescription('Bảng cần cấu hình').setRequired(true).addChoices({ name: 'Chat', value: 'chat' }, { name: 'Voice', value: 'voice' }))
                .addBooleanOption(o => o.setName('bat').setDescription('Bật/tắt; để trống để xem trạng thái'))),
        new SlashCommandBuilder()
            .setName('ticketroles').setDescription('Cấu hình 3 vai trò BQT được tag khi mở hoặc Hủy nhận ticket')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addSubcommand(s => s.setName('cauhinh').setDescription('Chọn 3 vai trò BQT')
                .addRoleOption(o => o.setName('vai_tro_1').setDescription('Vai trò BQT thứ nhất').setRequired(true))
                .addRoleOption(o => o.setName('vai_tro_2').setDescription('Vai trò BQT thứ hai').setRequired(true))
                .addRoleOption(o => o.setName('vai_tro_3').setDescription('Vai trò BQT thứ ba').setRequired(true)))
            .addSubcommand(s => s.setName('tudong').setDescription('Dùng lại 3 vai trò quản trị cao nhất'))
            .addSubcommand(s => s.setName('xem').setDescription('Xem vai trò đang được tag')),
        new SlashCommandBuilder()
            .setName('invites').setDescription('Kiểm tra thành viên tham gia qua lời mời')
            .addSubcommand(s => s.setName('nguoi_moi').setDescription('Danh sách thành viên được một người mời vào')
                .addUserOption(o => o.setName('nguoi_moi').setDescription('Người mời; để trống để xem của bạn'))
                .addIntegerOption(o => o.setName('trang').setDescription('Trang danh sách').setMinValue(1)))
            .addSubcommand(s => s.setName('thanh_vien').setDescription('Kiểm tra nguồn tham gia của một thành viên')
                .addUserOption(o => o.setName('nguoi_dung').setDescription('Thành viên; để trống để xem của bạn')))
            .addSubcommand(s => s.setName('event').setDescription('Xem top hoặc số người mời trong event hiện tại')
                .addUserOption(o => o.setName('nguoi_moi').setDescription('Xem riêng người mời; bỏ trống xem top'))
                .addIntegerOption(o => o.setName('trang').setDescription('Trang top lời mời').setMinValue(1)))
            .addSubcommand(s => s.setName('reset').setDescription('Quản trị: reset số liệu event, giữ lịch sử lời mời')
                .addBooleanOption(o => o.setName('xac_nhan').setDescription('Xác nhận reset về 0 để bắt đầu event mới').setRequired(true))),
        new SlashCommandBuilder()
            .setName('topinvites').setDescription('Xem top người mời trong event hiện tại')
            .addIntegerOption(o => o.setName('trang').setDescription('Trang top lời mời').setMinValue(1)),
        new SlashCommandBuilder()
            .setName('invitesetup').setDescription('Bật/tắt thông báo người mời và số thứ tự trong event')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addBooleanOption(o => o.setName('bat').setDescription('Bật/tắt đếm và thông báo; bỏ trống xem cấu hình'))
            .addChannelOption(o => o.setName('kenh').setDescription('Kênh thông báo lời mời').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)),
        new SlashCommandBuilder()
            .setName('boostsetup').setDescription('Bật/Tắt, chọn kênh và tùy chỉnh cảm ơn Boost')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addBooleanOption(o => o.setName('bat').setDescription('Bật hoặc tắt; để trống để xem cấu hình'))
            .addChannelOption(o => o.setName('kenh').setDescription('Kênh cảm ơn Boost').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
            .addStringOption(o => o.setName('tin_nhan').setDescription('Tin nhắn ngoài khung; {user}, {server}, {boosts}').setMaxLength(1500))
            .addStringOption(o => o.setName('noi_dung').setDescription('Nội dung khung cảm ơn; dùng \\n để xuống dòng').setMaxLength(3000))
            .addStringOption(o => o.setName('anh_nho').setDescription('URL HTTPS ảnh nhỏ; xóa để bỏ ảnh').setMaxLength(1000))
            .addStringOption(o => o.setName('anh_lon').setDescription('URL HTTPS banner; xóa để bỏ ảnh').setMaxLength(1000)),
        new SlashCommandBuilder()
            .setName('goodbye').setDescription('Bật/Tắt, chọn kênh và tùy chỉnh lời tạm biệt như Welcome')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addBooleanOption(o => o.setName('bat').setDescription('Bật hoặc tắt; để trống để xem cấu hình'))
            .addChannelOption(o => o.setName('kenh').setDescription('Kênh tạm biệt').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
            .addStringOption(o => o.setName('tin_nhan').setDescription('Tin nhắn ngoài khung; {user}, {username}, {server}').setMaxLength(1500))
            .addStringOption(o => o.setName('noi_dung').setDescription('Nội dung tạm biệt; {count} là số thành viên còn lại').setMaxLength(3000))
            .addStringOption(o => o.setName('anh_nho').setDescription('URL HTTPS ảnh nhỏ; xóa để bỏ ảnh').setMaxLength(1000))
            .addStringOption(o => o.setName('anh_lon').setDescription('URL HTTPS banner; xóa để bỏ ảnh').setMaxLength(1000)),
        new SlashCommandBuilder()
            .setName('broadcastupdate')
            .setDescription('Phát thông báo cập nhật hệ thống Components V2 tới kênh chính và liên server')
            .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
            .addBooleanOption(o => o.setName('force').setDescription('Bắt buộc gửi lại ngay cả khi đã gửi rồi').setRequired(false)),
        new SlashCommandBuilder()
            .setName('setupconfession').setDescription('Chọn kênh và làm mới Trạm sẻ chia')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addChannelOption(o => o.setName('kenh').setDescription('Kênh confession; để trống dùng kênh đã chọn').addChannelTypes(ChannelType.GuildText)),
        new SlashCommandBuilder()
            .setName('setupsystem')
            .setDescription('Cài đặt kênh nhận thông báo toàn hệ thống từ Admin Bot')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addChannelOption(option => 
                option.setName('kênh')
                    .setDescription('Chọn kênh để nhận thông báo hệ thống')
                    .addChannelTypes(ChannelType.GuildText)
                    .setRequired(true)
            ),

        new SlashCommandBuilder()
            .setName('sendsystem')
            .setDescription('Tổ chức Sự Kiện Liên Server - Giveaway xu xuyên server (Chỉ Owner)')
            .addStringOption(option => 
                option.setName('nội_dung')
                    .setDescription('Mô tả / nội dung sự kiện')
                    .setRequired(true)
            )
            .addIntegerOption(option =>
                option.setName('xu')
                    .setDescription('Số xu thưởng cho MỖI người thắng')
                    .setRequired(true)
                    .setMinValue(1)
            )
            .addStringOption(option =>
                option.setName('thời_gian')
                    .setDescription('Thời gian kết thúc (vd: 10m, 1h, 2h30m, 30s)')
                    .setRequired(true)
            )
            .addIntegerOption(option =>
                option.setName('số_người_thắng')
                    .setDescription('Số người thắng tối đa')
                    .setRequired(true)
                    .setMinValue(1)
                    .setMaxValue(50)
            )
            .addStringOption(option =>
                option.setName('ảnh')
                    .setDescription('URL ảnh banner cho sự kiện (tùy chọn)')
                    .setRequired(false)
            ),

        new SlashCommandBuilder()
            .setName('lock')
            .setDescription('Khóa kênh chat hiện tại')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),
            
        new SlashCommandBuilder()
            .setName('unlock')
            .setDescription('Mở khóa kênh chat hiện tại')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),

        new SlashCommandBuilder()
            .setName('confession')
            .setDescription('Gửi một confession công khai hoặc ẩn danh')
            .addStringOption(o => o.setName('nội_dung').setDescription('Nội dung confession').setMaxLength(3000).setRequired(true))
            .addStringOption(o => o.setName('che_do').setDescription('Cách đăng; mặc định ẩn danh').addChoices({ name: 'Ẩn danh', value: 'anonymous' }, { name: 'Công khai', value: 'public' })),

        new SlashCommandBuilder()
            .setName('configwelcome')
            .setDescription('Thiết lập cố định kênh hiển thị lời chào (Khóa tính năng tự động của setup)')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addChannelOption(option => 
                option.setName('kênh_welcome')
                .setDescription('Chọn kênh Welcome thủ công')
                .addChannelTypes(ChannelType.GuildText)
                .setRequired(true)
            ),

        new SlashCommandBuilder()
            .setName('setwelcome')
            .setDescription('Chỉnh sửa nội dung và hình ảnh của tin nhắn chào mừng')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addStringOption(option => option.setName('tin_nhắn_ngoài').setDescription('Sửa chữ phía trên khung Embed'))
            .addStringOption(option => option.setName('nội_dung_chính').setDescription('Sửa phần mô tả chính (Dùng \\n để xuống dòng, "xóa" để ẩn)'))
            .addStringOption(option => option.setName('ảnh_nhỏ_phải').setDescription('Dán link ảnh nhỏ, gõ "xóa" để về mặc định logo server'))
            .addStringOption(option => option.setName('ảnh_lớn_dưới').setDescription('Dán link ảnh lớn, gõ "xóa" để ẩn ảnh')),

        new SlashCommandBuilder()
            .setName('resetwelcome')
            .setDescription('Xóa kênh tùy chỉnh đã ghim và đưa cấu hình lời chào về mặc định ban đầu')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

        new SlashCommandBuilder()
            .setName('setup')
            .setDescription('Tự động khởi tạo hoặc sử dụng lại các kênh để làm mới nút bấm')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
        new SlashCommandBuilder()
            .setName('afk')
            .setDescription('Treo máy (AFK). Tự động thông báo nếu ai đó nhắc đến bạn.')
            .addStringOption(option => option.setName('lý_do').setDescription('Lý do bạn AFK').setRequired(true))
            .setIntegrationTypes([0, 1]).setContexts([0, 1, 2]),

        new SlashCommandBuilder()
            .setName('setupticket')
            .setDescription('Bật/Tắt hệ thống Ticket hỗ trợ')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addStringOption(option => 
                option.setName('trạng_thái')
                .setDescription('Bật hoặc Tắt hệ thống')
                .setRequired(true)
                .addChoices(
                    { name: '✅ Bật', value: 'on' },
                    { name: '🔌 Tắt', value: 'off' }
                )
            ),

        new SlashCommandBuilder()
            .setName('setupcategory')
            .setDescription('Bật/Tắt danh mục kênh')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addStringOption(option => 
                option.setName('trạng_thái')
                .setDescription('Bật hoặc Tắt danh mục')
                .setRequired(true)
                .addChoices(
                    { name: '✅ Bật', value: 'on' },
                    { name: '🔌 Tắt', value: 'off' }
                )
            ),

        new SlashCommandBuilder()
            .setName('category')
            .setDescription('Tạo bảng danh mục và thêm nội dung, liên kết kênh')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addSubcommand(sub => sub.setName('create').setDescription('Tạo tin nhắn danh mục mới')
                .addStringOption(o => o.setName('tieu_de').setDescription('Tiêu đề bảng danh mục').setMaxLength(200).setRequired(true))
                .addStringOption(o => o.setName('noi_dung').setDescription('Mô tả bảng; dùng \\n để xuống dòng').setMaxLength(2000))
                .addChannelOption(o => o.setName('kenh').setDescription('Kênh đăng bảng (mặc định kênh danh mục)').addChannelTypes(ChannelType.GuildText)))
            .addSubcommand(sub => sub.setName('add').setDescription('Thêm mục vào bảng danh mục đã tạo')
                .addStringOption(o => o.setName('noi_dung').setDescription('Nội dung mục; dùng \\n để xuống dòng').setMaxLength(4000).setRequired(true))
                .addStringOption(o => o.setName('ten').setDescription('Tên danh mục').setMaxLength(100))
                .addChannelOption(o => o.setName('kenh').setDescription('Kênh được liên kết trong mục'))
                .addStringOption(o => o.setName('tin_nhan').setDescription('ID bảng cần sửa (mặc định bảng mới nhất)').setMaxLength(20))),

        new SlashCommandBuilder()
            .setName('dashboard')
            .setDescription('Lấy link Dashboard web kèm khoá truy cập cho server này')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

        new SlashCommandBuilder()
            .setName('donate')
            .setDescription('Xem thông tin donate ủng hộ duy trì bot và mã QR chuyển khoản'),

        new SlashCommandBuilder()
            .setName('setupdonate')
            .setDescription('Tạo hoặc làm mới kênh ☕-donate hiển thị thông tin ủng hộ & mã QR')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

        new SlashCommandBuilder()
            .setName('resetsetup')
            .setDescription('Xóa các bảng nút bấm cũ để chuẩn bị làm mới hệ thống')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

        new SlashCommandBuilder()
            .setName('configticket')
            .setDescription('Custom tin nhắn chào mừng hiển thị bên trong phòng Ticket ẩn')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addStringOption(option => option.setName('nội_dung').setDescription('Nội dung lời nhắn mới (Dùng \\n để xuống dòng)').setRequired(true)),

        new SlashCommandBuilder()
            .setName('addnutticket')
            .setDescription('Tạo panel Ticket mới hoặc thêm tối đa 5 nút vào panel theo ID tin nhắn')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addChannelOption(option => option.setName('kênh_gửi').setDescription('Kênh hiển thị bảng Ticket').addChannelTypes(ChannelType.GuildText).setRequired(true))
            .addStringOption(option => option.setName('tin_nhan_id').setDescription('ID tin nhắn Ticket của Mimi cần thêm nút (bỏ trống để tạo tin mới)'))
            .addStringOption(option => option.setName('tiêu_đề').setDescription('Tiêu đề của bảng Ticket'))
            .addStringOption(option => option.setName('nội_dung').setDescription('Nội dung mô tả (hỗ trợ \\n để xuống dòng)'))
            .addAttachmentOption(option => option.setName('hình_nhỏ').setDescription('Ảnh thumbnail bên góc phải (Mặc định: Logo Server)'))
            .addAttachmentOption(option => option.setName('hình_lớn').setDescription('Ảnh banner to bên dưới'))
            .addStringOption(option => option.setName('nút1_loại').setDescription('Loại chức năng của nút 1').addChoices({ name: 'Tạo Ticket', value: 'ticket' }, { name: 'Liên Kết', value: 'link' }))
            .addStringOption(option => option.setName('nút1_tên').setDescription('Tên hiển thị của nút 1'))
            .addStringOption(option => option.setName('nút1_màu').setDescription('Màu của nút 1 (chỉ áp dụng Tạo Ticket)').addChoices({ name: 'Xanh dương', value: 'Primary' }, { name: 'Xanh lá', value: 'Success' }, { name: 'Đỏ', value: 'Danger' }, { name: 'Xám', value: 'Secondary' }))
            .addStringOption(option => option.setName('nút1_link').setDescription('Link URL (Bắt buộc nếu nút 1 là Liên Kết)'))
            .addStringOption(option => option.setName('nút2_loại').setDescription('Loại chức năng của nút 2').addChoices({ name: 'Tạo Ticket', value: 'ticket' }, { name: 'Liên Kết', value: 'link' }))
            .addStringOption(option => option.setName('nút2_tên').setDescription('Tên hiển thị của nút 2'))
            .addStringOption(option => option.setName('nút2_màu').setDescription('Màu của nút 2').addChoices({ name: 'Xanh dương', value: 'Primary' }, { name: 'Xanh lá', value: 'Success' }, { name: 'Đỏ', value: 'Danger' }, { name: 'Xám', value: 'Secondary' }))
            .addStringOption(option => option.setName('nút2_link').setDescription('Link URL của nút 2'))
            .addStringOption(option => option.setName('nút3_loại').setDescription('Loại chức năng của nút 3').addChoices({ name: 'Tạo Ticket', value: 'ticket' }, { name: 'Liên Kết', value: 'link' }))
            .addStringOption(option => option.setName('nút3_tên').setDescription('Tên hiển thị của nút 3'))
            .addStringOption(option => option.setName('nút3_màu').setDescription('Màu của nút 3').addChoices({ name: 'Xanh dương', value: 'Primary' }, { name: 'Xanh lá', value: 'Success' }, { name: 'Đỏ', value: 'Danger' }, { name: 'Xám', value: 'Secondary' }))
            .addStringOption(option => option.setName('nút3_link').setDescription('Link URL của nút 3'))
            .addStringOption(option => option.setName('nút4_loại').setDescription('Loại chức năng của nút 4').addChoices({ name: 'Tạo Ticket', value: 'ticket' }, { name: 'Liên Kết', value: 'link' }))
            .addStringOption(option => option.setName('nút4_tên').setDescription('Tên hiển thị của nút 4'))
            .addStringOption(option => option.setName('nút4_màu').setDescription('Màu của nút 4').addChoices({ name: 'Xanh dương', value: 'Primary' }, { name: 'Xanh lá', value: 'Success' }, { name: 'Đỏ', value: 'Danger' }, { name: 'Xám', value: 'Secondary' }))
            .addStringOption(option => option.setName('nút4_link').setDescription('Link URL của nút 4'))
            .addStringOption(option => option.setName('nút5_loại').setDescription('Loại chức năng của nút 5').addChoices({ name: 'Tạo Ticket', value: 'ticket' }, { name: 'Liên Kết', value: 'link' }))
            .addStringOption(option => option.setName('nút5_tên').setDescription('Tên hiển thị của nút 5'))
            .addStringOption(option => option.setName('nút5_link').setDescription('Link URL của nút 5')),

        new SlashCommandBuilder()
            .setName('setupverify')
            .setDescription('Chủ động Bật/Tắt hệ thống xác thực (Tách biệt hoàn toàn khỏi /setup)')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addStringOption(option => 
                option.setName('trạng_thái')
                .setDescription('Bật hoặc tắt xác thực; quản trị viên chủ động đặt lại khi cần')
                .setRequired(true)
                .addChoices(
                    { name: '✅ Bật', value: 'on' },
                    { name: '🔌 Tắt', value: 'off' }
                )
            )
            .addBooleanOption(option =>
                option.setName('gỡ_xác_thực_khi_mute')
                .setDescription('Khi mute 1 người (trừ bot), tự động gỡ role Đã Xác Thực và trả về Chưa Xác Thực')
            ),

        new SlashCommandBuilder()
            .setName('resetverify')
            .setDescription('(Tùy chọn) Tắt và xóa riêng cấu hình hệ thống xác thực, không ảnh hưởng phần khác')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

        new SlashCommandBuilder()
            .setName('reactionrole-create')
            .setDescription('Tạo bảng chọn vai trò thủ công hoặc mẫu sẵn Nam/Nữ, Game, Vùng miền')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
            .addChannelOption(option => 
                option.setName('kênh')
                .setDescription('Kênh hiển thị bảng chọn vai trò')
                .addChannelTypes(ChannelType.GuildText)
                .setRequired(true)
            )
            .addStringOption(option => option.setName('tiêu_đề').setDescription('Tiêu đề bảng chọn vai trò').setRequired(true).setMaxLength(200))
            .addStringOption(option => option.setName('nội_dung').setDescription('Mô tả hướng dẫn phía trên (Dùng \\n để xuống dòng)'))
            .addStringOption(o => o.setName('mẫu').setDescription('Tạo sẵn vai trò và bảng chọn; bỏ trống để tạo bảng Emoji thủ công')
                .addChoices({name:'Nam / Nữ',value:'gioi_tinh'}, {name:'Game',value:'game'}, {name:'Vùng miền',value:'vung_mien'}, {name:'Tất cả',value:'tat_ca'})),

        new SlashCommandBuilder()
            .setName('reactionrole-add')
            .setDescription('Gắn 1 Emoji vào 1 Vai trò trên bảng Reaction Role đã tạo')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
            .addStringOption(option => option.setName('id_tin_nhắn').setDescription('ID tin nhắn của bảng chọn vai trò').setRequired(true))
            .addStringOption(option => option.setName('emoji').setDescription('Emoji dùng để thả (VD: 🎮 hoặc emoji server <:tên:id>)').setRequired(true).setAutocomplete(true))
            .addRoleOption(option => option.setName('vai_trò').setDescription('Vai trò sẽ được cấp khi thả Emoji này').setRequired(true))
            .addStringOption(option => option.setName('mô_tả').setDescription('Mô tả ngắn cho vai trò này (hiện trong bảng)')),

        new SlashCommandBuilder()
            .setName('reactionrole-remove')
            .setDescription('Gỡ 1 Emoji khỏi bảng chọn vai trò (Không xóa cả bảng)')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles)
            .addStringOption(option => option.setName('id_tin_nhắn').setDescription('ID tin nhắn của bảng chọn vai trò').setRequired(true))
            .addStringOption(option => option.setName('emoji').setDescription('Emoji cần gỡ khỏi bảng').setRequired(true).setAutocomplete(true)),

        new SlashCommandBuilder()
            .setName('reactionrole-reset')
            .setDescription('Xóa toàn bộ bảng + dữ liệu Reaction Role (Không ảnh hưởng /setup, /resetsetup)')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageRoles),

        new SlashCommandBuilder()
            .setName('setupfeedback')
            .setDescription('Thiết lập kênh góp ý (Tách biệt /setup)')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
            .addStringOption(o => o.setName('trạng_thái').setDescription('Bật hoặc Tắt hệ thống góp ý').setRequired(true)
                .addChoices({ name: '✅ Bật', value: 'on' }, { name: '🔌 Tắt', value: 'off' })),

        new SlashCommandBuilder()
            .setName('setupdoctin')
            .setDescription('Thiết lập kênh đọc tin nhắn bằng giọng nói TTS (Tách biệt /setup)')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
            .addStringOption(o => o.setName('trạng_thái').setDescription('Bật hoặc Tắt hệ thống đọc tin nhắn').setRequired(true)
                .addChoices({ name: '✅ Bật', value: 'on' }, { name: '🔌 Tắt', value: 'off' })),

        new SlashCommandBuilder()
            .setName('gopy')
            .setDescription('Gửi góp ý về kênh góp ý của server')
            .addStringOption(o => o.setName('loại').setDescription('Chọn loại góp ý').setRequired(true)
                .addChoices(
                    { name: '📢 Góp ý công khai (hiển thị tên bạn)', value: 'public' },
                    { name: '🔒 Góp ý ẩn danh (ẩn danh tính)', value: 'anonymous' }
                ))
            .addStringOption(o => o.setName('nội_dung').setDescription('Nội dung góp ý của bạn').setRequired(true).setMaxLength(1000)),

        new SlashCommandBuilder()
            .setName('invite')
            .setDescription('Tạo link mời vĩnh viễn cho server này')
            .setDefaultMemberPermissions(PermissionFlagsBits.CreateInstantInvite),

        new SlashCommandBuilder()
            .setName('setupgiveaway')
            .setDescription('Tạo phòng Giveaway (Tách biệt /setup)')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
            .addStringOption(o => o.setName('trạng_thái').setDescription('Bật hoặc Tắt').setRequired(true)
                .addChoices({ name: '✅ Bật', value: 'on' }, { name: '🔌 Tắt', value: 'off' })),

        new SlashCommandBuilder()
            .setName('giveawaycreate')
            .setDescription('Tạo Giveaway mới trong kênh Giveaway')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addStringOption(o => o.setName('tiêu_đề').setDescription('Tiêu đề Giveaway').setRequired(true))
            .addStringOption(o => o.setName('phần_thưởng').setDescription('Mô tả phần thưởng').setRequired(true))
            .addIntegerOption(o => o.setName('thời_gian').setDescription('Thời gian diễn ra').setRequired(true).setMinValue(1))
            .addStringOption(o => o.setName('đơn_vị').setDescription('Đơn vị thời gian').setRequired(true)
                .addChoices(
                    { name: 'Phút', value: 'minutes' },
                    { name: 'Giờ', value: 'hours' },
                    { name: 'Ngày', value: 'days' }
                ))
            .addIntegerOption(o => o.setName('số_người_thắng').setDescription('Số người thắng (mặc định: 1)').setMinValue(1).setMaxValue(20))
            .addRoleOption(o => o.setName('vai_trò_tag').setDescription('Vai trò cần tag khi bắt đầu (tùy chọn)')),

        new SlashCommandBuilder()
            .setName('resetverify-all')
            .setDescription('🔴 [ADMIN ONLY] Gỡ role Đã Xác Thực và gán lại Chưa Xác Thực cho toàn bộ thành viên')
            .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

        new SlashCommandBuilder()
            .setName('setupattendance')
            .setDescription('Bật hoặc Tắt hệ thống Chấm công nhân sự độc lập (Tách biệt /setup)')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addStringOption(o => o.setName('trạng_thái').setDescription('Bật hoặc Tắt').setRequired(true)
                .addChoices({ name: '🟢 Bật', value: 'on' }, { name: '🔴 Tắt', value: 'off' })),

        new SlashCommandBuilder()
            .setName('setupvoiceroom')
            .setDescription('Tạo hệ thống phòng Voice riêng tự động (Tách biệt /setup)')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
            .addStringOption(o => o.setName('trạng_thái').setDescription('Bật hoặc Tắt hệ thống Voice Room').setRequired(true)
                .addChoices({ name: '✅ Bật', value: 'on' }, { name: '🔌 Tắt', value: 'off' })),

        new SlashCommandBuilder()
            .setName('resetbot')
            .setDescription('[Owner Only] Quét toàn bộ server, dọn config, đồng bộ kênh, nhắc server chưa setup')
            .setDefaultMemberPermissions('0'),

        new SlashCommandBuilder()
            .setName('resetgame')
            .setDescription('[Owner Only] Khởi động lại toàn bộ trạng thái các trò chơi đang chạy')
            .setDefaultMemberPermissions('0'),

        new SlashCommandBuilder()
            .setName('serverlist')
            .setDescription('[Owner Only] Xem toàn bộ server bot đang tham gia kèm link mời')
            .setDefaultMemberPermissions('0'),

        new SlashCommandBuilder()
            .setName('broadcast')
            .setDescription('Mở bảng tương tác thiết kế thông báo liên server (Components V2)')
            .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
        new SlashCommandBuilder()
            .setName('thongbao')
            .setDescription('Gửi thông báo CHIA MỤC (đẹp, nhiều phần) vào một kênh trong server')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addChannelOption(o => o.setName('kênh').setDescription('Kênh sẽ đăng thông báo').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(true))
            .addStringOption(o => o.setName('tiêu_đề').setDescription('Tiêu đề lớn ở đầu thông báo').setRequired(true).setMaxLength(200))
            .addStringOption(o => o.setName('nội_dung').setDescription('Các mục, cách nhau bằng " | ". Mỗi mục dạng "Tiêu đề mục :: nội dung"').setRequired(true).setMaxLength(3500))
            .addStringOption(o => o.setName('màu').setDescription('Màu viền (hex, VD: #5865F2). Mặc định: xanh Discord').setRequired(false).setMaxLength(7))
            .addStringOption(o => o.setName('chân_trang').setDescription('Dòng ghi chú nhỏ ở cuối (tùy chọn)').setRequired(false).setMaxLength(300))
            .addBooleanOption(o => o.setName('gắn_mọi_người').setDescription('Có gắn @everyone kèm thông báo không? (mặc định: Không)').setRequired(false))
            .addRoleOption(o => o.setName('vai_trò_tag').setDescription('Vai trò cần ping (tùy chọn)'))
            .addAttachmentOption(o => o.setName('ảnh').setDescription('Đính kèm ảnh PNG/JPG/GIF/WebP, tối đa 10 MB'))
            .addStringOption(o => o.setName('link_ảnh').setDescription('Link HTTPS ảnh lớn trong thông báo').setMaxLength(2000)),

        new SlashCommandBuilder()
            .setName('setprefix')
            .setDescription('Thay đổi tiền tố lệnh prefix cho server này (mặc định: mi)')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addStringOption(o => o.setName('prefix').setDescription('Tiền tố mới (VD: m, bot, sv — không dấu cách)').setRequired(true).setMaxLength(5)),

        new SlashCommandBuilder()
            .setName('resetbalance')
            .setDescription('Quản lý xu, dữ liệu kinh tế & test (Chỉ Owner)')
            .setDefaultMemberPermissions('0')  // Ẩn hoàn toàn với mọi người trừ OWNER tự dùng
            .addStringOption(o => o.setName('action').setDescription('Chọn hành động').setRequired(true)
                .addChoices(
                    { name: '➕ add — Thêm xu (cho bản thân hoặc người được tag)', value: 'add' },
                    { name: '🧪 test / max — Bật chế độ Test (Max Xu) & lưu số dư cũ', value: 'max' },
                    { name: '🎮 untest — Tắt chế độ Test & khôi phục số dư cũ', value: 'untest' },
                    { name: '💰 resetxu — Reset xu 1 người cụ thể về 0 (áp dụng cả Owner)', value: 'resetxu' },
                    { name: '✨ resetxp — Reset XP và Cấp độ 1 người về 0', value: 'resetxp' },
                    { name: '🌾 resetdat — Reset Ruộng đất & Nông sản 1 người về mặc định', value: 'resetdat' },
                    { name: '👤 resetalluser — Reset toàn bộ xu, xp, đất của 1 người', value: 'resetuser' },
                    { name: '🌐 resetall — Reset toàn bộ dữ liệu mọi người dùng', value: 'resetall' }
                ))
            .addIntegerOption(o => o.setName('amount').setDescription('Số xu cần thêm (dùng với action=add)').setMinValue(1))
            .addUserOption(o => o.setName('người_dùng').setDescription('Tag người cần xử lý (mặc định là chính mình nếu để trống)')),

        new SlashCommandBuilder()
            .setName('banminigame')
            .setDescription('Cấm người chơi tham gia tất cả minigame cá cược (Admin & Owner)')
            .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
            .addUserOption(o => o.setName('người_dùng').setDescription('Người dùng cần cấm').setRequired(true))
            .addStringOption(o => o.setName('thời_gian').setDescription('Thời gian cấm (VD: 10m, 1h, 1d) (Trống = vĩnh viễn)')).addStringOption(o => o.setName('lý_do').setDescription('Lý do cấm minigame')),

        new SlashCommandBuilder()
            .setName('unbanminigame')
            .setDescription('Gỡ lệnh cấm minigame cho người chơi (Admin & Owner)')
            .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
            .addUserOption(o => o.setName('người_dùng').setDescription('Người dùng cần gỡ cấm').setRequired(true)),

        new SlashCommandBuilder()
            .setName('remind')
            .setDescription('Đặt lịch nhắc nhở cá nhân (VD: 10m, 1h, 1d)')
            .addStringOption(o => o.setName('thời_gian').setDescription('Khoảng thời gian (VD: 10m, 1h30m, 2d, 30s)').setRequired(true))
            .addStringOption(o => o.setName('nội_dung').setDescription('Nội dung cần nhắc nhở').setRequired(true)),

        new SlashCommandBuilder()
            .setName('avatar')
            .setDescription('Xem ảnh đại diện của bản thân hoặc người dùng khác')
            .addUserOption(o => o.setName('người_dùng').setDescription('Thành viên muốn xem (mặc định: bản thân)'))
            .addStringOption(o => o.setName('loại').setDescription('Loại ảnh (mặc định: profile toàn cầu)')
                .addChoices(
                    { name: '🌐 Ảnh Profile (toàn cầu)', value: 'global' },
                    { name: '🏠 Ảnh tại máy chủ này', value: 'server' }
                )),

        new SlashCommandBuilder()
            .setName('setupemoji')
            .setDescription('Cài bộ emoji Mimi vào máy chủ, dùng lại emoji đã có')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuildExpressions),
        new SlashCommandBuilder()
            .setName('addemoji')
            .setDescription('Thêm emoji tùy chỉnh vào server (Hỗ trợ: emoji Discord, link từ emoji.gg/discadia)')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageEmojisAndStickers)
            .addStringOption(o => o.setName('nguồn').setDescription('Paste emoji Discord (<:tên:id>), ID, hoặc link ảnh từ emoji.gg/discadia').setRequired(false))
            .addStringOption(o => o.setName('tên').setDescription('Tên đặt cho emoji (VD: mimi_crown, neon_shield)').setRequired(false))
            .addAttachmentOption(o => o.setName('ảnh').setDescription('Tải file ảnh/gif trực tiếp để tạo emoji').setRequired(false)),

        new SlashCommandBuilder()
            .setName('daokimcuong')
            .setDescription('Trò chơi Đào Kim Cương (Mines kiểu OwO): Dò tìm 3x3 né bom săn thưởng lớn')
            .addStringOption(o => o.setName('tiền_cược').setDescription('Số tiền cược (VD: 50000, 50k hoặc all). Bỏ trống để đào khoáng sản miễn phí').setRequired(false))
            .addIntegerOption(o => o.setName('số_bom').setDescription('Số lượng bom ẩn trong 9 ô (1 đến 8 quả, mặc định: 1)').setMinValue(1).setMaxValue(8).setRequired(false)),

        new SlashCommandBuilder()
            .setName('mines')
            .setDescription('Trò chơi Đào Kim Cương Mines (Chuẩn phong cách OwO)')
            .addStringOption(o => o.setName('tiền_cược').setDescription('Số tiền cược (VD: 50000, 50k hoặc all)').setRequired(true))
            .addIntegerOption(o => o.setName('số_bom').setDescription('Số lượng bom ẩn trong 9 ô (1 đến 8 quả, mặc định: 1)').setMinValue(1).setMaxValue(8).setRequired(false)),

        new SlashCommandBuilder()
            .setName('caothap')
            .setDescription('Trò chơi Cao Thấp (Hi-Lo): Dự đoán lá bài tiếp theo cao hơn hay thấp hơn')
            .addStringOption(o => o.setName('tiền_cược').setDescription('Số tiền cược (hoặc all)').setRequired(true)),

        new SlashCommandBuilder()
            .setName('sendembed')
            .setDescription('Tạo và gửi tin nhắn Embed với nút bấm tùy chỉnh')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
            .addChannelOption(o => o.setName('kênh').setDescription('Kênh gửi embed').addChannelTypes(ChannelType.GuildText).setRequired(true))
            .addStringOption(o => o.setName('tiêu_đề').setDescription('Tiêu đề embed').setRequired(true))
            .addStringOption(o => o.setName('nội_dung').setDescription('Nội dung embed (\\n để xuống dòng)').setRequired(true))
            .addStringOption(o => o.setName('màu').setDescription('Màu HEX (VD: #FF0000 — mặc định: #5865F2)'))
            .addStringOption(o => o.setName('ảnh_nhỏ').setDescription('URL ảnh thumbnail góc phải'))
            .addStringOption(o => o.setName('ảnh_lớn').setDescription('URL ảnh banner phía dưới'))
            .addStringOption(o => o.setName('footer').setDescription('Chữ footer'))
            .addStringOption(o => o.setName('nút1_tên').setDescription('Tên nút link 1'))
            .addStringOption(o => o.setName('nút1_link').setDescription('URL nút link 1'))
            .addStringOption(o => o.setName('nút2_tên').setDescription('Tên nút link 2'))
            .addStringOption(o => o.setName('nút2_link').setDescription('URL nút link 2'))
            .addStringOption(o => o.setName('nút3_tên').setDescription('Tên nút link 3'))
            .addStringOption(o => o.setName('nút3_link').setDescription('URL nút link 3')),

        new SlashCommandBuilder()
            .setName('clear')
            .setDescription('Xóa một số lượng tin nhắn gần nhất trong kênh hiện tại')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
            .addIntegerOption(o => o.setName('số_lượng').setDescription('Số tin nhắn cần xóa (1-100)').setRequired(true).setMinValue(1).setMaxValue(100)),

        new SlashCommandBuilder()
            .setName('kick')
            .setDescription('Kick một thành viên khỏi server')
            .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers)
            .addUserOption(o => o.setName('thành_viên').setDescription('Thành viên cần kick').setRequired(true))
            .addStringOption(o => o.setName('lý_do').setDescription('Lý do kick (tùy chọn)').setMaxLength(1000)),

        new SlashCommandBuilder()
            .setName('ban')
            .setDescription('Ban một thành viên khỏi server')
            .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers)
            .addUserOption(o => o.setName('thành_viên').setDescription('Thành viên cần ban').setRequired(true))
            .addStringOption(o => o.setName('lý_do').setDescription('Lý do ban (tùy chọn)').setMaxLength(1000))
            .addIntegerOption(o => o.setName('xóa_tin_nhắn').setDescription('Xóa tin nhắn trong N ngày gần đây (0-7, mặc định 0)').setMinValue(0).setMaxValue(7)),

        new SlashCommandBuilder()
            .setName('mute')
            .setDescription('Mute thành viên — thời gian tự động leo thang (1 phút → 7 ngày qua 5 lần)')
            .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
            .addUserOption(o => o.setName('thành_viên').setDescription('Thành viên cần mute').setRequired(true))
            .addStringOption(o => o.setName('lý_do').setDescription('Lý do mute (tùy chọn)').setMaxLength(1000)),

        new SlashCommandBuilder()
            .setName('unmute')
            .setDescription('Gỡ timeout (mute) cho một thành viên')
            .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
            .addUserOption(o => o.setName('thành_viên').setDescription('Thành viên cần gỡ mute').setRequired(true))
            .addStringOption(o => o.setName('lý_do').setDescription('Lý do gỡ mute (tùy chọn)').setMaxLength(1000)),

        new SlashCommandBuilder()
            .setName('canhcao')
            .setDescription('Cảnh cáo thủ công — đủ 5 lần cảnh cáo (kể cả tự động) sẽ tự động Mute')
            .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
            .addUserOption(o => o.setName('thành_viên').setDescription('Thành viên cần cảnh cáo').setRequired(true))
            .addStringOption(o => o.setName('lý_do').setDescription('Lý do cảnh cáo (tùy chọn)').setMaxLength(1000)),

        new SlashCommandBuilder()
            .setName('kyluat')
            .setDescription('Xem lịch sử vi phạm kỷ luật của bản thân hoặc thành viên khác')
            .addUserOption(o => o.setName('thành_viên').setDescription('Thành viên cần xem (bỏ trống để tự kiểm tra)').setRequired(false))
            .addStringOption(o => o.setName('loại').setDescription('Loại số đếm muốn chỉnh (Admin Only)')
                .addChoices(
                    { name: 'Cảnh cáo', value: 'warnCount' },
                    { name: 'Mute', value: 'muteCount' },
                    { name: 'Kick', value: 'kickCount' },
                    { name: 'Ban', value: 'banCount' }
                ))
            .addIntegerOption(o => o.setName('giá_trị').setDescription('Giá trị mới muốn đặt cho loại số đếm ở trên (Admin Only)').setMinValue(0)),

        new SlashCommandBuilder()
            .setName('setupmodlog')
            .setDescription('Bật/Tắt kênh nhật ký quản trị riêng cho Admin (kick/ban/mute, sửa/xóa tin nhắn, đổi tên/avatar)')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addStringOption(o => o.setName('trạng_thái').setDescription('Bật hoặc Tắt hệ thống nhật ký').setRequired(true)
                .addChoices({ name: '✅ Bật', value: 'on' }, { name: '🔌 Tắt', value: 'off' })),

        new SlashCommandBuilder()
            .setName('join')
            .setDescription('Mời bot tham gia vào kênh thoại của bạn'),

        new SlashCommandBuilder()
            .setName('leave')
            .setDescription('Ngắt kết nối và cho bot rời khỏi kênh thoại'),

        new SlashCommandBuilder()
            .setName('nowplaying')
            .setDescription('Hiển thị bảng điều khiển bài hát đang phát'),

        new SlashCommandBuilder()
            .setName('antiraid')
            .setDescription('Cấu hình và kiểm soát hệ thống bảo vệ máy chủ Anti-Raid')
            .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
            .addSubcommand(s => s.setName('trangthai').setDescription('Xem trạng thái hoạt động của hệ thống Anti-Raid'))
            .addSubcommand(s => s.setName('lockdown').setDescription('Khóa hoặc mở khóa khẩn cấp toàn bộ kênh chat')
                .addStringOption(o => o.setName('chế_độ').setDescription('Bật hoặc tắt khóa khẩn cấp').setRequired(true)
                    .addChoices({ name: '🔒 Bật Khóa Khẩn Cấp (Lockdown)', value: 'on' }, { name: '🔓 Mở Khóa Server', value: 'off' }))),

        new SlashCommandBuilder()
            .setName('play')
            .setDescription('Phát nhạc từ YouTube, Spotify, SoundCloud — tìm theo tên hoặc dán link')
            .addStringOption(o => o.setName('từ_khóa').setDescription('Tên bài, link bài hát hoặc playlist YouTube/SoundCloud (tối đa 50 bài)').setRequired(true))
            .addStringOption(o => o.setName('nguồn').setDescription('Nguồn tìm kiếm (mặc định: Tự động — YouTube, bị chặn thì SoundCloud)').setRequired(false)
                .addChoices(
                    { name: '✨ Tự động (YouTube & SoundCloud)', value: 'auto' },
                    { name: '🔴 YouTube', value: 'youtube' },
                    { name: '🟠 SoundCloud', value: 'soundcloud' }
                )),
        new SlashCommandBuilder()
            .setName('queue')
            .setDescription('Xem danh sách hàng đợi nhạc hiện tại của server'),

        new SlashCommandBuilder()
            .setName('autoplay')
            .setDescription('Bật/Tắt chế độ tự động phát nhạc khi hết hàng đợi'),

        new SlashCommandBuilder()
            .setName('247')
            .setDescription('Bật/Tắt chế độ treo bot 24/7 trong kênh thoại'),
        new SlashCommandBuilder()
            .setName('changelog')
            .setDescription('[Admin] Gửi thông báo cập nhật vào kênh chỉ định'),

        new SlashCommandBuilder()
            .setName('sek')
            .setDescription('Tua bài đang phát tới mốc thời gian bất kỳ (vd: 90 hoặc 1:30 hoặc 1m30s)')
            .addStringOption(o => o.setName('thời_điểm').setDescription('Giây (90) hoặc phút:giây (1:30) hoặc 1m30s').setRequired(true)),

        new SlashCommandBuilder()
            .setName('yeuthich')
            .setDescription('Xem danh sách bài hát yêu thích của bạn và phát lại'),

        new SlashCommandBuilder()
            .setName('album')
            .setDescription('Quản lý album nhạc cá nhân của bạn')
            .addSubcommand(s => s.setName('xem').setDescription('Xem tất cả album của bạn hoặc chi tiết 1 album')
                .addStringOption(o => o.setName('tên').setDescription('Tên album muốn xem chi tiết').setRequired(false)))
            .addSubcommand(s => s.setName('tao').setDescription('Tạo một album mới')
                .addStringOption(o => o.setName('tên').setDescription('Tên album (tối đa 50 ký tự)').setRequired(true)))
            .addSubcommand(s => s.setName('them').setDescription('Thêm bài ĐANG PHÁT vào một album')
                .addStringOption(o => o.setName('tên').setDescription('Tên album cần thêm bài vào').setRequired(true)))
            .addSubcommand(s => s.setName('phat').setDescription('Phát toàn bộ một album vào hàng đợi')
                .addStringOption(o => o.setName('tên').setDescription('Tên album cần phát').setRequired(true)))
            .addSubcommand(s => s.setName('xoa').setDescription('Xóa một album của bạn')
                .addStringOption(o => o.setName('tên').setDescription('Tên album cần xóa').setRequired(true))),

        new SlashCommandBuilder()
            .setName('dj')
            .setDescription('Cấu hình nhạc cho server: DJ role, âm lượng mặc định')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
            .addSubcommand(s => s.setName('xem').setDescription('Xem cấu hình nhạc hiện tại của server'))
            .addSubcommand(s => s.setName('role').setDescription('Đặt vai trò DJ (chỉ DJ + admin mới điều khiển nhạc)')
                .addRoleOption(o => o.setName('vai_trò').setDescription('Vai trò DJ. Bỏ trống để gỡ DJ role.').setRequired(false)))
            .addSubcommand(s => s.setName('amluong').setDescription('Đặt âm lượng mặc định khi bắt đầu phát (0-150%)')
                .addIntegerOption(o => o.setName('phần_trăm').setDescription('Từ 0 đến 150').setRequired(true).setMinValue(0).setMaxValue(150))),

        new SlashCommandBuilder()
            .setName('loibaihat')
            .setDescription('Xem lời bài hát đang phát, hoặc tìm lời theo tên bài')
            .addStringOption(o => o.setName('tên_bài').setDescription('Tên bài muốn tìm lời. Bỏ trống = bài đang phát.').setRequired(false)),

                new SlashCommandBuilder()
            .setName('caonhanh')
            .setDescription('Câu cá nhanh hàng loạt (thời gian chờ = số lần câu / phút)')
            .addIntegerOption(o => o.setName('so_lan').setDescription('Số lần muốn câu (1 đến 30 lần, mặc định: 10)').setRequired(false).setMinValue(1).setMaxValue(30)),
        new SlashCommandBuilder()
            .setName('cauca')
            .setDescription('Đi câu cá thư giãn nhận xu và cá vào kho đồ'),
        new SlashCommandBuilder()
            .setName('timnhanh')
            .setDescription('Tìm kiếm đồ cổ nhanh hàng loạt (độ hiếm giảm nhẹ, thời gian chờ = số lần / phút)')
            .addIntegerOption(o => o.setName('so_lan').setDescription('Số lần muốn tìm (1 đến 30 lần, mặc định: 10)').setRequired(false).setMinValue(1).setMaxValue(30)),
        new SlashCommandBuilder()
            .setName('timdo')
            .setDescription('Khai quật và tìm kiếm đồ cổ quý hiếm'),
        new SlashCommandBuilder()
            .setName('farm')
            .setDescription('Mở nông trại MIMI Farm: Trồng trọt, tưới nước, thu hoạch và làm giàu'),

        new SlashCommandBuilder()
            .setName('shop')
            .setDescription('Mở siêu thị MIMI Bot: Mua hạt giống, mở rộng đất, nhẫn cưới, ảnh bìa'),

        new SlashCommandBuilder()
            .setName('help')
            .setDescription('Xem bảng hướng dẫn sử dụng tất cả các tính năng của bot')
    ];

    const botId = botClientId || client.user.id;
    const rest = new REST({ version: '10' }).setToken(botToken);
    try {
        // Discord không hỗ trợ custom emoji trong tên choice/mô tả slash command.
        const plainCommand = value => {
            const data = typeof value.toJSON === 'function' ? value.toJSON() : value;
            const copy = { ...data };
            if (copy.description) copy.description = require('./communityEmojis').plainUiText(copy.description);
            if (copy.choices) copy.choices = copy.choices.map(choice => ({ ...choice, name: require('./communityEmojis').plainUiText(choice.name) }));
            if (copy.options) copy.options = copy.options.map(plainCommand);
            return copy;
        };
        await rest.put(Routes.applicationCommands(botId), { body: commands.map(plainCommand) });
    } catch (error) {
        console.error('❌ Lỗi đồng bộ lệnh:', error);
    }

    // Cập nhật mã/restart không tự phát thông báo ra các cộng đồng.

    // ── Quét & dọn config của các server bot không còn tham gia (bị kick/rời khi bot offline) ──
    await pruneDepartedGuilds({ client, config, save: saveConfig });

    client.guilds.cache.forEach(guild => {
        if (config.guilds && config.guilds[guild.id]) {
            scanAndRescueTickets(guild, config.guilds[guild.id]);

            const gConfig = config.guilds[guild.id];
            if (gConfig.voiceRooms) {
                Object.keys(gConfig.voiceRooms).forEach(channelId => {
                    const vc = guild.channels.cache.get(channelId);
                    if (!vc) { delete gConfig.voiceRooms[channelId]; return; }
                    cleanupEmptyVoiceRoom(guild, gConfig, vc);
                });
                saveConfig();
            }
        }
    });

    checkWeeklyReset();
    // startDailyVerifyReset(); // ⏹️ ĐÃ NGẮT: Theo yêu cầu vô hiệu hóa tự động reset bot / xác thực hàng ngày
    startMonthlyModReset();
    startYearlyModReset();
    startAutoCheckOut();
    initReminders();

    // Khôi phục timer đếm ngược cho các giveaway còn đang chạy sau khi bot restart
    for (const guildId in config.guilds) {
        const gCfg = config.guilds[guildId];
        if (!gCfg.isGiveawaySetup || !gCfg.giveawayChannelId || !gCfg.giveaways) continue;
        const giveChan = client.channels.cache.get(gCfg.giveawayChannelId);
        if (!giveChan) continue;

        for (const [msgId, g] of Object.entries(gCfg.giveaways)) {
            if (g.ended) continue;
            if (Date.now() >= g.endTime) {
                g.ended = true; saveConfig();
                await updateGiveawayEmbed(giveChan, msgId, g, true);
                const parts = g.participants || [];
                if (parts.length === 0) {
                    giveChan.send({ content: `🎉 **Giveaway "${g.title}" đã kết thúc!**\n😔 Không có ai tham gia.` }).catch(() => null);
                } else {
                    const winnerIds = [...parts].sort(() => Math.random() - 0.5).slice(0, Math.min(g.winners, parts.length));
                    giveChan.send({ content: `🎉 **Giveaway "${g.title}" đã kết thúc!**\n🏆 Người thắng: ${winnerIds.map(id => `<@${id}>`).join(', ')}\n🎁 Phần thưởng: **${g.prize}**\n\nChúc mừng! 🎊`, allowedMentions: { parse: [], users: winnerIds } }).catch(() => null);
                }
                continue;
            }

            const intervalId = setInterval(async () => {
                const fresh = gCfg.giveaways?.[msgId];
                if (!fresh || fresh.ended) { clearInterval(intervalId); giveawayTimers.delete(msgId); return; }
                if (Date.now() >= fresh.endTime) {
                    clearInterval(intervalId); giveawayTimers.delete(msgId);
                    fresh.ended = true; saveConfig();
                    await updateGiveawayEmbed(giveChan, msgId, fresh, true);
                    const parts = fresh.participants || [];
                    if (parts.length === 0) {
                        giveChan.send({ content: `🎉 **Giveaway "${fresh.title}" đã kết thúc!**\n😔 Không có ai tham gia.` }).catch(() => null);
                    } else {
                        const winnerIds = [...parts].sort(() => Math.random() - 0.5).slice(0, Math.min(fresh.winners, parts.length));
                        giveChan.send({ content: `🎉 **Giveaway "${fresh.title}" đã kết thúc!**\n🏆 Người thắng: ${winnerIds.map(id => `<@${id}>`).join(', ')}\n🎁 Phần thưởng: **${fresh.prize}**\n\nChúc mừng! 🎊`, allowedMentions: { parse: [], users: winnerIds } }).catch(() => null);
                    }
                } else {
                    await updateGiveawayEmbed(giveChan, msgId, fresh, false);
                }
            }, 30_000);
            giveawayTimers.set(msgId, intervalId);
        }
    }
});

// -----------------------------------------------------------------
// 👋 HỆ THỐNG XỬ LÝ LỜI CHÀO (WELCOME) KHI THÀNH VIÊN VÀO SERVER
// -----------------------------------------------------------------
// -----------------------------------------------------------------
// 🆕 TỰ ĐỘNG KHÓA KÊNH MỚI TẠO SAU KHI ĐÃ SETUP XÁC THỰC
// -----------------------------------------------------------------
client.on('channelCreate', async (channel) => {
    const guild = channel.guild; if (!guild) return;
    const gConfig = getGuildConfig(guild.id);
    if (!gConfig.isVerifySetup || !gConfig.unverifiedRoleId) return;
    if (channel.id === gConfig.verifyChannelId) return;
    if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildVoice && channel.type !== ChannelType.GuildCategory) return;

    channel.permissionOverwrites.edit(gConfig.unverifiedRoleId, { ViewChannel: false }).catch(err => {
        console.error(`❌ Không thể tự khóa kênh mới "${channel.name}" với role Chưa Xác Thực:`, err.message);
    });
});

// -----------------------------------------------------------------
// 🎉 LỜI CẢM ƠN KHI BOT ĐƯỢC THÊM VÀO MÁY CHỦ MỚI
// -----------------------------------------------------------------
client.on('guildCreate', async (guild) => {
    try {
        const me = guild.members.me;
        const targetChannel = (guild.systemChannel && me && guild.systemChannel.permissionsFor(me)?.has(PermissionFlagsBits.SendMessages))
            ? guild.systemChannel
            : guild.channels.cache.find(c => c.type === ChannelType.GuildText && me &&
                c.permissionsFor(me)?.has(PermissionFlagsBits.SendMessages) && c.permissionsFor(me)?.has(PermissionFlagsBits.ViewChannel));

        const thanksEmbed = new EmbedBuilder()
            .setColor('#F5B942')
            .setTitle('🎉 Cảm ơn vì đã thêm MIMI BOT!')
            .setDescription(
                `Xin chào **${guild.name}**! Mình là **MIMI BOT** — trợ lý đa năng cho server của bạn 🤖\n\n` +
                `👉 Gõ \`/setup\` để khởi tạo nhanh các hệ thống cơ bản (Welcome, Ticket, Chấm công).\n` +
                `👉 Gõ \`/help\` để xem toàn bộ tính năng và lệnh có sẵn.\n\n` +
                `Cảm ơn bạn đã tin tưởng MIMI BOT! 💛`
            )
            .setFooter({ text: 'MIMI BOT — Một bot, toàn bộ server' })
            .setTimestamp();
        const thanksPayload = embedToV2Payload(thanksEmbed);

        if (targetChannel) await targetChannel.send(thanksPayload).catch(() => null);

        // Gửi thêm cho chủ server qua DM (không chặn nếu họ tắt DM từ thành viên lạ)
        const owner = await guild.fetchOwner().catch(() => null);
        if (owner) owner.send(thanksPayload).catch(() => null);
    } catch (err) {
        console.error('❌ [GuildCreate] Lỗi gửi lời cảm ơn:', err.message);
    }
});

// -----------------------------------------------------------------
// 📋 NHẬT KÝ: TIN NHẮN BỊ SỬA
// -----------------------------------------------------------------
client.on('messageUpdate', async (oldMsg, newMsg) => {
    try {
        if (!newMsg.guild || newMsg.author?.bot) return;
        if (oldMsg.content === newMsg.content) return; // Bỏ qua nếu chỉ đổi embed/ghim, nội dung văn bản không đổi
        if (!oldMsg.content && !newMsg.content) return;

        const gConfig = getGuildConfig(newMsg.guild.id);
        if (!gConfig.isModLogSetup) return;

        const embed = new EmbedBuilder()
            .setColor('#F1C40F')
            .setTitle('✏️ Tin Nhắn Đã Bị Sửa')
            .addFields(
                { name: '👤 Tác giả', value: `${newMsg.author?.tag || 'Không rõ'} (\`${newMsg.author?.id || '?'}\`)${newMsg.member?.communicationDisabledUntilTimestamp > Date.now() ? ' **[🔇 ĐANG BỊ MUTE]**' : ''}`, inline: true },
                { name: '📍 Kênh', value: `${newMsg.channel}`, inline: true },
                { name: '📝 Nội dung cũ', value: (oldMsg.content || '*Trống*').slice(0, 1000) },
                { name: '📝 Nội dung mới', value: (newMsg.content || '*Trống*').slice(0, 1000) }
            )
            .setTimestamp();

        await sendModLog(newMsg.guild, gConfig, embedToV2Payload(embed));
    } catch (err) {
        console.error('❌ [ModLog] Lỗi ghi log sửa tin nhắn:', err.message);
    }
});

// -----------------------------------------------------------------
// 📋 NHẬT KÝ: TIN NHẮN BỊ XÓA
// -----------------------------------------------------------------
client.on('messageDelete', async (msg) => {
    try {
        if (!msg.guild || msg.author?.bot) return;

        const gConfig = getGuildConfig(msg.guild.id);
        if (!gConfig.isModLogSetup) return;
        if (!msg.content && (!msg.attachments || msg.attachments.size === 0)) return; // Không có gì để log

        const embed = new EmbedBuilder()
            .setColor('#E74C3C')
            .setTitle('🗑️ Tin Nhắn Đã Bị Xóa')
            .addFields(
                { name: '👤 Tác giả', value: `${msg.author?.tag || 'Không rõ'} (\`${msg.author?.id || '?'}\`)`, inline: true },
                { name: '📍 Kênh', value: `${msg.channel}`, inline: true },
                { name: '📝 Nội dung', value: (msg.content || '*Không có nội dung văn bản (có thể là ảnh/file)*').slice(0, 1000) }
            )
            .setTimestamp();

        if (msg.attachments && msg.attachments.size > 0) {
            embed.addFields({ name: '📎 Tệp đính kèm', value: msg.attachments.map(a => a.name).join(', ').slice(0, 1000) });
        }

        await sendModLog(msg.guild, gConfig, embedToV2Payload(embed));
    } catch (err) {
        console.error('❌ [ModLog] Lỗi ghi log xóa tin nhắn:', err.message);
    }
});

// -----------------------------------------------------------------
// 📋 NHẬT KÝ: ĐỔI BIỆT DANH (NICKNAME) TRONG SERVER
// -----------------------------------------------------------------
client.on('guildMemberUpdate', async (oldMember, newMember) => {
    try {
        if (oldMember.nickname === newMember.nickname) return;
        if (newMember.user.bot) return;

        const gConfig = getGuildConfig(newMember.guild.id);
        if (!gConfig.isModLogSetup) return;

        const embed = new EmbedBuilder()
            .setColor('#3498DB')
            .setTitle('✏️ Biệt Danh Đã Thay Đổi')
            .addFields(
                { name: '👤 Thành viên', value: `${newMember.user.tag} (\`${newMember.id}\`)`, inline: true },
                { name: '📝 Biệt danh cũ', value: oldMember.nickname || '*Không có*', inline: true },
                { name: '📝 Biệt danh mới', value: newMember.nickname || '*Không có*', inline: true }
            )
            .setTimestamp();

        await sendModLog(newMember.guild, gConfig, embedToV2Payload(embed));
    } catch (err) {
        console.error('❌ [ModLog] Lỗi ghi log đổi biệt danh:', err.message);
    }
});

// -----------------------------------------------------------------
// 📋 NHẬT KÝ: ĐỔI TÊN TÀI KHOẢN (USERNAME) / AVATAR TOÀN CỤC
// Sự kiện toàn cục (không theo server) -> phát lại cho MỌI server chung
// mà thành viên đó đang tham gia và đang bật nhật ký quản trị.
// -----------------------------------------------------------------
client.on('userUpdate', async (oldUser, newUser) => {
    try {
        if (newUser.bot) return;
        const usernameChanged = oldUser.username !== newUser.username;
        const avatarChanged = oldUser.avatar !== newUser.avatar;
        if (!usernameChanged && !avatarChanged) return;

        for (const guild of client.guilds.cache.values()) {
            const gConfig = getGuildConfig(guild.id);
            if (!gConfig.isModLogSetup) continue;
            if (!guild.members.cache.has(newUser.id)) continue; // Chỉ log nếu người này còn ở trong server đó

            const embed = new EmbedBuilder()
                .setColor('#9B59B6')
                .setTitle(usernameChanged && avatarChanged ? '✏️ Đổi Tên & Avatar Tài Khoản' : (usernameChanged ? '✏️ Đổi Tên Tài Khoản' : '🖼️ Đổi Avatar Tài Khoản'))
                .addFields({ name: '👤 Người dùng', value: `${newUser.tag} (\`${newUser.id}\`)` });

            if (usernameChanged) embed.addFields(
                { name: '📝 Tên cũ', value: oldUser.username, inline: true },
                { name: '📝 Tên mới', value: newUser.username, inline: true }
            );
            if (avatarChanged) embed.setThumbnail(newUser.displayAvatarURL());

            embed.setTimestamp();
            await sendModLog(guild, gConfig, embedToV2Payload(embed));
        }
    } catch (err) {
        console.error('❌ [ModLog] Lỗi ghi log đổi tên/avatar:', err.message);
    }
});

// -----------------------------------------------------------------
// 🔍 TRA CỨU LỊCH SỬ MUTE/KICK/BAN TẠI KÊNH NHẬT KÝ QUẢN TRỊ
// Admin gửi ID (hoặc @mention) một thành viên vào kênh nhật ký -> bot
// trả lại số lần mute/kick/ban của người đó trong server này.
// -----------------------------------------------------------------
client.on('messageCreate', async (msg) => {
    if (isTrapMessage(msg, config.guilds?.[msg.guild?.id])) return;
    try {
        if (msg.author.bot || !msg.guild) return;

        const gConfig = getGuildConfig(msg.guild.id);
        if (!gConfig.isModLogSetup || msg.channel.id !== gConfig.modLogChannelId) return;
        if (!msg.member?.permissions.has(PermissionFlagsBits.ManageGuild)) return;

        const raw = msg.content.trim();
        let targetId = null;
        if (/^\d{17,20}$/.test(raw)) {
            targetId = raw;
        } else {
            const mentionMatch = raw.match(/^<@!?(\d{17,20})>$/);
            if (mentionMatch) targetId = mentionMatch[1];
        }
        if (!targetId) return; // Không phải ID/mention hợp lệ -> bỏ qua, không phải mọi tin nhắn trong kênh đều là tra cứu

        const history = (gConfig.modHistory && gConfig.modHistory[targetId]) || { warnCount: 0, muteCount: 0, kickCount: 0, banCount: 0 };
        const targetUser = await client.users.fetch(targetId).catch(() => null);

        const embed = new EmbedBuilder()
            .setColor('#3498DB')
            .setTitle('📋 Lịch Sử Kỷ Luật')
            .addFields(
                { name: '👤 Thành viên', value: targetUser ? `${targetUser.tag} (\`${targetId}\`)` : `\`${targetId}\` (không tìm thấy người dùng)` },
                { name: '⚠️ Số lần Cảnh cáo', value: `${history.warnCount || 0}`, inline: true },
                { name: '🔇 Số lần Mute', value: `${history.muteCount}`, inline: true },
                { name: '👢 Số lần Kick', value: `${history.kickCount}`, inline: true },
                { name: '🔨 Số lần Ban', value: `${history.banCount}`, inline: true },
                { name: '📐 Quy tắc leo thang', value: 'Cứ **5 lần Cảnh Cáo** → tự động **Mute**\nCứ **5 lần Mute** → tự động **Kick**\nCứ **5 lần Kick** → tự động **Ban**\n🗓️ Toàn bộ bộ đếm tự **reset về 0** vào **00:00 ngày 1 hàng tháng** (lịch sử vẫn được giữ).' }
            )
            .setTimestamp();

        if (targetUser) embed.setThumbnail(targetUser.displayAvatarURL());

        await msg.reply(embedToV2Payload(embed, { allowedMentions: { repliedUser: false } })).catch(() => null);
    } catch (err) {
        console.error('❌ [ModLog Lookup] Lỗi tra cứu lịch sử:', err.message);
    }
});

// -----------------------------------------------------------------
// 🔊 KÊNH ĐỌC TIN NHẮN (TTS) — ai nhắn vào kênh này, bot đọc lên trong voice
// -----------------------------------------------------------------
client.on('messageCreate', async (msg) => {
    if (isTrapMessage(msg, config.guilds?.[msg.guild?.id])) return;
    try {
        if (msg.author.bot || !msg.guild) return;

        const gConfig = getGuildConfig(msg.guild.id);
        if (!gConfig.isTtsSetup || msg.channel.id !== gConfig.ttsChannelId) return;
        if (!isTtsReady()) return;

        // Người gửi phải đang ở trong 1 kênh thoại
        const voiceChannel = msg.member?.voice?.channel;
        if (!voiceChannel) {
            await msg.react('🔇').catch(() => null); // Báo: bạn chưa vào kênh thoại
            return;
        }

        // Bot cần quyền Kết nối + Nói ở kênh thoại đó
        const botPerms = voiceChannel.permissionsFor(msg.guild.members.me);
        if (!botPerms?.has(PermissionFlagsBits.Connect) || !botPerms?.has(PermissionFlagsBits.Speak)) {
            await msg.react('⛔').catch(() => null);
            return;
        }

        // NHẠC ƯU TIÊN: nếu server đang phát nhạc thì bỏ qua tin này để không cướp kết nối
        const mq = musicQueues.get(msg.guild.id);
        if (mq && mq.connection && mq.connection.state.status !== voiceLib.VoiceConnectionStatus.Destroyed) {
            await msg.react('⏸️').catch(() => null); // Báo: bot đang bận phát nhạc
            return;
        }

        // Chuẩn hóa nội dung, bỏ qua tin không có gì để đọc (chỉ ảnh/emoji/link)
        const text = sanitizeTtsText(msg);
        if (!text) {
            await msg.react('❔').catch(() => null);
            return;
        }

        const { error } = await enqueueTts(msg.guild, voiceChannel, text);
        if (error) {
            await msg.react('❌').catch(() => null);
            return;
        }
        await msg.react('🗣️').catch(() => null); // Báo: đã đưa vào hàng đợi đọc
    } catch (err) {
        console.error('❌ [TTS] Lỗi xử lý tin nhắn đọc:', err.message);
    }
});

// -----------------------------------------------------------------
// 🚫 KÊNH ADMIN QUẢN LÝ TỪ CẤM
// Admin (quyền Manage Guild) gõ trực tiếp vào kênh này để thêm từ cấm.
// Gõ "-từ" để xóa 1 từ khỏi danh sách. Gõ "list" để xem danh sách hiện tại.
// -----------------------------------------------------------------
client.on('messageCreate', async (msg) => {
    if (isTrapMessage(msg, config.guilds?.[msg.guild?.id])) return;
    try {
        if (msg.author.bot || !msg.guild) return;
        const gConfig = getGuildConfig(msg.guild.id);
        if (!gConfig.bannedWordsChannelId || msg.channel.id !== gConfig.bannedWordsChannelId) return;
        if (!msg.member?.permissions.has(PermissionFlagsBits.ManageGuild)) {
            await msg.delete().catch(() => null);
            return;
        }

        const raw = msg.content.trim();
        if (!gConfig.bannedWords) gConfig.bannedWords = [];

        if (raw.toLowerCase() === 'list') {
            if (!gConfig.bannedWords.length) {
                await msg.reply({ content: '📋 Danh sách từ cấm hiện đang trống.', allowedMentions: { repliedUser: false } })
                    .catch(err => console.error('❌ [Từ cấm] Không gửi được danh sách:', err.message));
                return;
            }

            // Cắt danh sách thành nhiều tin: giới hạn 2000 ký tự/tin của Discord
            const MAX_CHUNK = 1800;
            const chunks = [];
            let current = '';
            for (const word of gConfig.bannedWords) {
                const piece = current ? `, ${word}` : word;
                if (current.length + piece.length > MAX_CHUNK) {
                    if (current) chunks.push(current);
                    current = word.slice(0, MAX_CHUNK);
                } else {
                    current += piece;
                }
            }
            if (current) chunks.push(current);

            for (let i = 0; i < chunks.length; i++) {
                const header = i === 0 ? `📋 **Danh sách từ cấm (${gConfig.bannedWords.length}):**\n` : '';
                const content = `${header}\`\`\`${chunks[i]}\`\`\``;
                if (i === 0) {
                    await msg.reply({ content, allowedMentions: { repliedUser: false } })
                        .catch(err => console.error('❌ [Từ cấm] Không gửi được danh sách:', err.message));
                } else {
                    await msg.channel.send({ content })
                        .catch(err => console.error('❌ [Từ cấm] Không gửi được danh sách:', err.message));
                }
            }
            return;
        }

        if (raw.startsWith('-')) {
            const word = raw.slice(1).trim().toLowerCase();
            const idx = gConfig.bannedWords.findIndex(w => w.toLowerCase() === word);
            if (idx === -1) {
                await msg.reply({ content: `⚠️ \`${word}\` không có trong danh sách từ cấm.`, allowedMentions: { repliedUser: false } }).catch(() => null);
            } else {
                gConfig.bannedWords.splice(idx, 1);
                saveConfig();
                await msg.reply({ content: `🗑️ Đã xóa \`${word}\` khỏi danh sách từ cấm.`, allowedMentions: { repliedUser: false } }).catch(() => null);
            }
            return;
        }

        const word = raw.toLowerCase();
        if (!word) return;
        if (gConfig.bannedWords.some(w => w.toLowerCase() === word)) {
            await msg.reply({ content: `⚠️ \`${word}\` đã có trong danh sách rồi.`, allowedMentions: { repliedUser: false } }).catch(() => null);
            return;
        }
        gConfig.bannedWords.push(word);
        saveConfig();
        await msg.reply({ content: `✅ Đã thêm \`${word}\` vào danh sách từ cấm. (Gõ \`-${word}\` để xóa, \`list\` để xem toàn bộ danh sách)`, allowedMentions: { repliedUser: false } }).catch(() => null);
    } catch (err) {
        console.error('❌ [BannedWords Manage] Lỗi:', err.message);
    }
});

// -----------------------------------------------------------------
// 🚫 LỌC TỪ CẤM TOÀN SERVER — TỰ ĐỘNG XÓA + CẢNH CÁO
// Quét TẤT CẢ kênh (trừ kênh quản lý từ cấm). Vi phạm -> xóa tin nhắn +
// cảnh cáo (dùng chung 1 bộ đếm với /canhcao thủ công).
// Cứ 5 lần Cảnh Cáo -> tự động Mute -> cứ 5 Mute -> Kick -> cứ 5 Kick -> Ban.
// -----------------------------------------------------------------
client.on('messageCreate', async (msg) => {
    if (isTrapMessage(msg, config.guilds?.[msg.guild?.id])) return;
    try {
        if (msg.author.bot || !msg.guild || !msg.member) return;
        const gConfig = getGuildConfig(msg.guild.id);
        if (!gConfig.bannedWords || gConfig.bannedWords.length === 0) return;
        if (msg.channel.id === gConfig.bannedWordsChannelId) return; // Kênh quản lý từ cấm không bị lọc
        if (msg.member.permissions.has(PermissionFlagsBits.ManageGuild)) return; // Admin không bị lọc

        const hit = findBannedWord(msg.content, gConfig);
        if (!hit) return;

        await msg.delete().catch(() => null);
        const actionResult = await recordModAction(msg.guild, gConfig, msg.author.id, 'warn', `Sử dụng từ cấm trong chat: "${hit}"`, 'MimiBot (Tự động)');

        const record = gConfig.modHistory[msg.author.id];
        const warnCount = record ? record.warnCount : 1;
        const remainder = warnCount % 5;
        const untilMute = remainder === 0 ? 0 : 5 - remainder;

        const warnMsg = await msg.channel.send({
            content: `🚫 ${msg.author} tin nhắn chứa **từ cấm** đã bị xóa — **Cảnh cáo lần ${warnCount}**.` +
                (untilMute > 0 ? ` Còn **${untilMute} lần** nữa sẽ bị tự động **Mute**.` : ' Đã đủ 5 lần cảnh cáo → tự động **Mute**!')
        }).catch(() => null);
        setTimeout(() => warnMsg?.delete().catch(() => null), 8000);

        // Nếu leo thang (Mute/Kick/Ban) thất bại ở bất kỳ tầng nào do role/quyền bot -> báo rõ cho Admin biết
        const failureMessages = describeEscalationFailures(actionResult, `${msg.author}`);
        for (const fm of failureMessages) {
            await msg.channel.send({ content: fm }).catch(() => null);
        }
    } catch (err) {
        console.error('❌ [BannedWords Filter] Lỗi:', err.message);
    }
});

client.on('guildMemberAdd', async (member) => {
    const guild = member.guild; if (!guild) return; 
    const gConfig = getGuildConfig(guild.id);

    if (gConfig.isVerifySetup) {
        if (member.user.bot) {
            // Bot vào server → tự động cấp role ĐÃ XÁC THỰC (bỏ qua bước xác thực thủ công)
            if (gConfig.verifiedRoleId) {
                const vRole = guild.roles.cache.get(gConfig.verifiedRoleId);
                if (!vRole) {
                    gConfig.verifiedRoleId = null;
                    saveConfig();
                } else {
                    member.roles.add(vRole).catch(() => null);
                }
            }
        } else {
            // Người dùng thường → cấp role CHƯA XÁC THỰC như bình thường
            if (gConfig.unverifiedRoleId) {
                const uRole = guild.roles.cache.get(gConfig.unverifiedRoleId);
                if (!uRole) {
                    gConfig.unverifiedRoleId = null;
                    saveConfig();
                } else {
                    member.roles.add(uRole).catch(() => null);
                }
            }
        }
    }

    let welcomeChannel = gConfig.welcomeChannelId ? guild.channels.cache.get(gConfig.welcomeChannelId) : null;
    if (!welcomeChannel) return;

    let finalThumbnail = gConfig.embedThumbnail || member.user.displayAvatarURL({ dynamic: true, size: 256 }) || null;
    let contentText = gConfig.contentMessage ? gConfig.contentMessage.replace(/{user}/g, `<@${member.id}>`).replace(/{server}/g, guild.name) : `Welcome <@${member.id}> to ${guild.name}`;

    const welcomeEmbed = new EmbedBuilder()
        .setColor('#1E1F22') 
        .setAuthor({ name: member.user.tag, iconURL: member.user.displayAvatarURL({ dynamic: true }) }) 
        .setTitle(guild.name) 
        .setThumbnail(finalThumbnail)  // Avatar cá nhân của người mới vào
        .setDescription(gConfig.embedDescription ? gConfig.embedDescription.replace(/\\n/g, '\n').replace(/{user}/g, `<@${member.id}>`).replace(/{server}/g, guild.name) : `Chào mừng bạn đã tham gia vào máy chủ nhé! 🎉`)
        .setFooter({ text: `You are member #${guild.memberCount}` })
        .setTimestamp();

    if (gConfig.embedImage) welcomeEmbed.setImage(gConfig.embedImage);

    if (gConfig.isVerifySetup && gConfig.verifyChannelId && guild.channels.cache.get(gConfig.verifyChannelId)) {
        welcomeEmbed.addFields({
            name: '🛡️ Nhắc Nhở Xác Thực',
            value: `Vui lòng vào kênh <#${gConfig.verifyChannelId}> và nhấn nút **"✅ Xác Thực Ngay"** để mở khóa toàn bộ kênh của server!`
        });
    }

    welcomeChannel.send({ content: contentText, embeds: [welcomeEmbed] }).catch(() => {});
});

// -----------------------------------------------------------------
// 🎭 HỆ THỐNG XỬ LÝ THẢ/GỠ REACTION ĐỂ CẤP/GỠ VAI TRÒ (RIÊNG BIỆT)
// -----------------------------------------------------------------
client.on('messageReactionAdd', async (reaction, user) => {
    try {
        if (user.bot) return;
        if (reaction.partial) await reaction.fetch().catch(() => null);
        if (reaction.message.partial) await reaction.message.fetch().catch(() => null);

        const message = reaction.message;
        const guild = message.guild; if (!guild) return;

        const gConfig = getGuildConfig(guild.id);
        if (!gConfig.reactionRoles) return;
        const panelData = gConfig.reactionRoles[message.id];
        if (!panelData) return;

        const key = reaction.emoji.id || reaction.emoji.name;
        const roleEntry = panelData.roles[key];
        if (!roleEntry) return;

        const member = await guild.members.fetch(user.id).catch(() => null);
        if (!member) return;

        await member.roles.add(roleEntry.roleId).catch(err => 
            console.error(`❌ [Reaction Role] Không thể cấp vai trò cho ${user.tag}:`, err.message)
        );
    } catch (err) {
        console.error('❌ Lỗi hệ thống messageReactionAdd (Reaction Role):', err);
    }
});

client.on('messageReactionRemove', async (reaction, user) => {
    try {
        if (user.bot) return;
        if (reaction.partial) await reaction.fetch().catch(() => null);
        if (reaction.message.partial) await reaction.message.fetch().catch(() => null);

        const message = reaction.message;
        const guild = message.guild; if (!guild) return;

        const gConfig = getGuildConfig(guild.id);
        if (!gConfig.reactionRoles) return;
        const panelData = gConfig.reactionRoles[message.id];
        if (!panelData) return;

        const key = reaction.emoji.id || reaction.emoji.name;
        const roleEntry = panelData.roles[key];
        if (!roleEntry) return;

        const member = await guild.members.fetch(user.id).catch(() => null);
        if (!member) return;

        await member.roles.remove(roleEntry.roleId).catch(err => 
            console.error(`❌ [Reaction Role] Không thể gỡ vai trò của ${user.tag}:`, err.message)
        );
    } catch (err) {
        console.error('❌ Lỗi hệ thống messageReactionRemove (Reaction Role):', err);
    }
});

client.on('messageCreate', async (message) => {
    if (isTrapMessage(message, config.guilds?.[message.guild?.id])) return;
    if (message.author.bot) return;

    const forwardDMs = process.env.FORWARD_BOT_DMS_TO_OWNER !== 'false';
    const forwardMentions = process.env.FORWARD_BOT_MENTIONS_TO_OWNER !== 'false';
    const cooldownSeconds = Number(process.env.OWNER_NOTIFICATION_COOLDOWN_SECONDS) || 30;

    // Direct Message (DM) to Bot
    if (!message.guild) {
        const replyKey = `bot_reply_dm:${message.author.id}`;
        if (!buttonCooldowns.has(replyKey)) {
            buttonCooldowns.set(replyKey, true);
            setTimeout(() => buttonCooldowns.delete(replyKey), Math.min(cooldownSeconds, 10) * 1000);
            await message.reply({ content: `👋 Mimi đã nhận được tin nhắn của bạn. Bạn có thể mô tả yêu cầu rõ hơn, hoặc tham gia máy chủ hỗ trợ: ${SUPPORT_LINK}`, allowedMentions: { repliedUser: false } }).catch(() => null);
        }
        if (!forwardDMs || message.author.id === OWNER_ID) return;
        const cooldownKey = `owner_dm:${message.author.id}`;
        if (!buttonCooldowns.has(cooldownKey)) {
            buttonCooldowns.set(cooldownKey, true);
            setTimeout(() => buttonCooldowns.delete(cooldownKey), cooldownSeconds * 1000);

            const ownerUser = await client.users.fetch(OWNER_ID).catch(() => null);
            if (ownerUser) {
                const attachmentsText = message.attachments.size > 0
                    ? `\n📎 File đính kèm (${message.attachments.size}): ` + message.attachments.map(a => a.url).join(', ')
                    : '';

                const dmEmbed = new EmbedBuilder()
                    .setColor('#F1C40F')
                    .setTitle('📬 BÁO CÁO: NGƯỜI DÙNG GỬI TIN NHẮN DM CHO BOT')
                    .setDescription(
                        `👤 **Người gửi:** ${message.author.tag} (\`${message.author.id}\`)\n` +
                        `🕒 **Thời gian:** ${formatTimeVN(Date.now())}\n\n` +
                        `**Nội dung tin nhắn:**\n${message.content || '*(Không có văn bản)*'}${attachmentsText}`
                    )
                    .setFooter({ text: 'MIMI BOT Notification System' });
                await ownerUser.send(embedToV2Payload(dmEmbed)).catch(() => null);
            }
        }
        return;
    }

    // Direct Mention to Bot in Server
    if (message.guild && message.mentions.has(client.user) && !message.mentions.everyone && !message.content.startsWith('/')) {
        const replyKey = `bot_reply_mention:${message.author.id}`;
        if (!buttonCooldowns.has(replyKey)) {
            buttonCooldowns.set(replyKey, true);
            setTimeout(() => buttonCooldowns.delete(replyKey), Math.min(cooldownSeconds, 10) * 1000);
            const cleanContent = message.content.replace(new RegExp(`<@!?${client.user.id}>`, 'g'), '').trim();
            const answer = cleanContent
                ? `👋 Mimi đã nhận được lời nhắn của bạn: **${cleanContent.slice(0, 300)}**. Dùng lệnh **mihelp** để xem tính năng.`
                : '👋 Mimi đây. Bạn cần mình hỗ trợ gì? Dùng lệnh **mihelp** để xem các lệnh.';
            await message.reply({ content: answer, allowedMentions: { repliedUser: false } }).catch(() => null);
        }
        if (!forwardMentions) return;
        const cooldownKey = `owner_mention:${message.author.id}`;
        if (!buttonCooldowns.has(cooldownKey)) {
            buttonCooldowns.set(cooldownKey, true);
            setTimeout(() => buttonCooldowns.delete(cooldownKey), cooldownSeconds * 1000);

            const ownerUser = await client.users.fetch(OWNER_ID).catch(() => null);
            if (ownerUser) {
                const msgLink = `https://discord.com/channels/${message.guild.id}/${message.channel.id}/${message.id}`;
                const mentionEmbed = new EmbedBuilder()
                    .setColor('#3498DB')
                    .setTitle('🔔 BÁO CÁO: NGƯỜI DÙNG TAG BOT TRONG SERVER')
                    .setDescription(
                        `👤 **Người gửi:** ${message.author.tag} (\`${message.author.id}\`)\n` +
                        `🏰 **Server:** ${message.guild.name} (\`${message.guild.id}\`)\n` +
                        `💬 **Kênh:** <#${message.channel.id}>\n` +
                        `🔗 **Link tin nhắn:** [Mở tin nhắn trên Discord](${msgLink})\n\n` +
                        `**Nội dung:**\n${message.content}`
                    )
                    .setFooter({ text: 'MIMI BOT Notification System' });

                await ownerUser.send(embedToV2Payload(mentionEmbed)).catch(() => null);
            }
        }
    }
});

// =====================================================================
// 🎣 HỆ THỐNG CÂU CÁ & CÂU NHANH (BỘ LỆNH ĐỘC QUYỀN)
// ---------------------------------------------------------------------
// Quy tắc thời gian đợi: số lần câu = số phút chờ (câu 10 lần -> đợi 10 phút)
// =====================================================================
const FISH_POOL = [
    { id: null, name: 'Khúc Gỗ Mục', price: 0, emoji: '🪵', weight: 40, rarity: 'Rác' },
    { id: null, name: 'Chiếc Giày Cũ', price: 0, emoji: '👞', weight: 30, rarity: 'Rác' },
    { id: 'ca_thuong', name: 'Cá Bảy Màu', price: 1000, emoji: '🐟', weight: 100, rarity: 'Thường' },
    { id: 'ca_thuong', name: 'Cá Rô Phi', price: 1500, emoji: '🐟', weight: 90, rarity: 'Thường' },
    { id: 'ca_kha', name: 'Cá Hồi', price: 3000, emoji: '🐠', weight: 70, rarity: 'Khá' },
    { id: 'ca_hiem', name: 'Cá Ngừ Đại Dương', price: 8000, emoji: '🐡', weight: 40, rarity: 'Hiếm' },
    { id: 'ca_cuchiem', name: 'Cá Mập Con', price: 15000, emoji: '🦈', weight: 15, rarity: 'Cực Hiếm' },
    { id: 'ca_thanthoai', name: 'Cá Heo Hồng', price: 50000, emoji: '🐬', weight: 5, rarity: 'Thần Thoại' },
    { id: 'ca_truyenthuyet', name: 'Tiên Cá', price: 200000, emoji: '🧜‍♀️', weight: 1, rarity: 'Truyền Thuyết' },
];

function executeFishing(userId, username, avatarUrl, count = 1) {
    const userData = getUserData(userId);
    if (!userData.cancau_uses || userData.cancau_uses <= 0) {
        return {
            ok: false,
            message: '❌ Bạn không có **🎣 Cần Câu** hoặc cần câu đã hỏng! Hãy vào cửa hàng (`mishop` hoặc `/shop`) để mua Cần Câu (10,000 xu/10 lần câu).'
        };
    }

    if (userData.cancau_uses < count) {
        return {
            ok: false,
            message: `❌ Cần câu của bạn chỉ còn **${userData.cancau_uses} lần** sử dụng (bạn yêu cầu **${count} lần**)! Hãy mua thêm Cần Câu trong \`mishop\` hoặc giảm số lần câu.`
        };
    }

    const now = Date.now();
    if (userData.cooldowns && userData.cooldowns.caoca && now < userData.cooldowns.caoca) {
        const leftSec = Math.ceil((userData.cooldowns.caoca - now) / 1000);
        const min = Math.floor(leftSec / 60);
        const sec = leftSec % 60;
        const timeStr = min > 0 ? `${min} phút ${sec} giây` : `${sec} giây`;
        return {
            ok: false,
            message: `⏳ Đang móc mồi và nghỉ ngơi... Vui lòng chờ **${timeStr}** nữa mới có thể câu tiếp!`
        };
    }

    // Trừ số lần cần câu & set thời gian đợi: số lần * 1 phút (câu 10 lần -> đợi 10 phút)
    userData.cancau_uses -= count;
    if (!userData.cooldowns) userData.cooldowns = {};
    const cooldownMs = count * 60 * 1000;
    userData.cooldowns.caoca = now + cooldownMs;

    if (!userData.inventory) userData.inventory = {};

    let totalWeight = FISH_POOL.reduce((sum, item) => sum + item.weight, 0);
    const catches = [];
    const fishTally = {};
    let totalEstPrice = 0;
    let trashCount = 0;

    for (let i = 0; i < count; i++) {
        let randomNum = Math.floor(Math.random() * totalWeight);
        let caughtFish = FISH_POOL[0];
        for (const fish of FISH_POOL) {
            if (randomNum < fish.weight) {
                caughtFish = fish;
                break;
            }
            randomNum -= fish.weight;
        }

        catches.push(caughtFish);
        if (caughtFish.id) {
            userData.inventory[caughtFish.id] = (userData.inventory[caughtFish.id] || 0) + 1;
            totalEstPrice += caughtFish.price;
            if (!fishTally[caughtFish.name]) {
                fishTally[caughtFish.name] = { ...caughtFish, count: 0 };
            }
            fishTally[caughtFish.name].count += 1;
        } else {
            trashCount++;
        }
    }

    saveEconomy();

    if (count === 1) {
        const caughtFish = catches[0];
        let desc = `🎣 **${username}** thả cần câu xuống nước... và giật được:\n\n`;
        desc += `**${caughtFish.emoji} ${caughtFish.name}**\n`;
        desc += `• **Độ hiếm:** ${caughtFish.rarity}\n`;
        if (caughtFish.id) {
            desc += `• **Đã cất vào kho đồ!** (Dùng \`mikho\` hoặc \`mikho bán\` để bán lấy xu)\n\n`;
        } else {
            desc += `• **Giá trị:** Trắng tay! 🗑️\n\n`;
        }
        desc += `🪝 Cần câu còn: **${userData.cancau_uses} lần** sử dụng.\n`;
        desc += `⏳ Thời gian chờ: **1 phút** *(Mẹo: Dùng \`micaonhanh [số_lần]\` để câu hàng loạt)*.`;
        if (userData.cancau_uses === 0) {
            desc += `\n⚠️ *Cần câu của bạn đã hỏng! Hãy mua cái mới trong \`mishop\`.*`;
        }

        const embed = new EmbedBuilder()
            .setColor(caughtFish.price > 10000 ? '#FFD700' : (caughtFish.price > 0 ? '#3498DB' : '#95A5A6'))
            .setTitle('🎣 KẾT QUẢ ĐI CÂU')
            .setDescription(desc)
            .setThumbnail(avatarUrl)
            .setTimestamp();

        return { ok: true, embed };
    }

    // Câu nhanh (count > 1)
    let desc = `🎣 **${username}** đã dùng kỹ năng câu nhanh **${count} lần** liên tiếp!\n\n`;
    desc += `**📋 CHIẾN LỢI PHẨM THU ĐƯỢC:**\n`;

    const tallyKeys = Object.keys(fishTally);
    if (tallyKeys.length === 0) {
        desc += `*Toàn vớt phải rác và đồ cũ mục nát (${trashCount} món), không câu được con cá nào!* 🗑️\n`;
    } else {
        for (const k of tallyKeys) {
            const item = fishTally[k];
            desc += `• ${item.emoji} **${item.name}** (${item.rarity}): \`x${item.count}\` *(Ước tính: ${(item.price * item.count).toLocaleString()} xu)*\n`;
        }
        if (trashCount > 0) {
            desc += `• 🗑️ Đồ cũ / Rác mục: \`x${trashCount}\`\n`;
        }
    }

    desc += `\n💰 **Tổng giá trị cá:** \`~${totalEstPrice.toLocaleString()} xu\``;
    desc += `\n📦 Tất cả cá đã tự động cất vào kho đồ! (Dùng \`mikho bán\` để bán lấy xu).`;
    desc += `\n\n🪝 **Cần câu còn:** \`${userData.cancau_uses} lần\` sử dụng.`;
    if (userData.cancau_uses === 0) {
        desc += `\n⚠️ *Cần câu của bạn đã hết lần dùng! Hãy mua cái mới trong \`mishop\`.*`;
    }
    desc += `\n⏳ **Thời gian chờ:** \`${count} phút\` (${count} lần câu = ${count} phút hồi phục).`;

    const embed = new EmbedBuilder()
        .setColor(totalEstPrice >= 50000 ? '#F1C40F' : (totalEstPrice >= 10000 ? '#3498DB' : '#2ECC71'))
        .setTitle(`🎣 KẾT QUẢ CÂU NHANH (${count} LẦN)`)
        .setDescription(desc)
        .setThumbnail(avatarUrl)
        .setFooter({ text: `Mimi Minigame • Câu ${count} lần đợi ${count} phút (1p/lần)` })
        .setTimestamp();

    return { ok: true, embed };
}

// =====================================================================
// 🔍 HỆ THỐNG TÌM ĐỒ CỔ & TÌM NHANH (GIẢM ĐỘ HIẾM KHI TÌM NHANH)
// ---------------------------------------------------------------------
// Quy tắc thời gian đợi: số lần tìm = số phút chờ (tìm 10 lần -> đợi 10 phút)
// =====================================================================
const ARTIFACT_POOLS = {
    do_co_4: {
        rarity: 'Truyền Thuyết',
        color: 0xF1C40F,
        emoji: '🌟',
        items: [
            'Chén Ngọc Hoàng Kim Cổ Đại',
            'Vương Miện Cổ Mạ Vàng',
            'Long Bội Triều Nguyễn',
            'Thanh Kiếm Cổ Cẩn Ngọc Hoàng Gia'
        ],
        priceRange: '200,000 - 500,000 xu',
        estVal: 350000
    },
    do_co_3: {
        rarity: 'Sử Thi',
        color: 0x9B59B6,
        emoji: '💜',
        items: [
            'Bình Gốm Chu Đậu Khảm Lam',
            'Tượng Phật Đồng Mạ Vàng Cổ',
            'Gương Đồng Cổ Thời Trần',
            'Ngọc Tỷ Khắc Chữ Nho Hoàng Gia'
        ],
        priceRange: '50,000 - 100,000 xu',
        estVal: 75000
    },
    do_co_2: {
        rarity: 'Hiếm',
        color: 0x3498DB,
        emoji: '💙',
        items: [
            'Đồng Xu Cổ Thời Lê',
            'Bát Sứ Hoa Mai Men Lam',
            'Rìu Đồng Cổ Đông Sơn',
            'Trâm Cài Tóc Bạc Cổ Khảm Đá'
        ],
        priceRange: '15,000 - 35,000 xu',
        estVal: 25000
    },
    do_co: {
        rarity: 'Thường',
        color: 0x2ECC71,
        emoji: '💚',
        items: [
            'Mảnh Gốm Cổ Men Rạn',
            'Bình Rượu Đất Nung Thời Lý',
            'Đĩa Sành Cổ Hoa Chanh',
            'Ngọc Bội Thô Khắc Họa Tiết Cổ'
        ],
        priceRange: '3,000 - 8,000 xu',
        estVal: 5500
    }
};

function executeSearching(userId, username, avatarUrl, count = 1, isFast = false, guildId = null) {
    const userData = getUserData(userId);
    const now = Date.now();
    const cooldownMs = count * 60 * 1000; // 1 phút / lần tìm
    if (!userData.cuoc_uses || userData.cuoc_uses < count) {
        return {
            ok: false,
            message: `❌ BẠN KHÔNG ĐỦ CUỐC!\nCần ít nhất **${count} lượt Cuốc** để đào đồ (bạn có ${userData.cuoc_uses || 0}).\nHãy vào cửa hàng ('/shop' hoặc 'mishop') mua thêm Cuốc (50,000 xu / 10 lượt đào).`
        };
    }
    userData.cuoc_uses -= count;

    const activeCooldown = userData.cooldowns?.timdo || (userData.lastTimDo ? userData.lastTimDo + 60000 : 0);
    if (activeCooldown && now < activeCooldown) {
        const leftSec = Math.ceil((activeCooldown - now) / 1000);
        const min = Math.floor(leftSec / 60);
        const sec = leftSec % 60;
        const timeStr = min > 0 ? `${min} phút ${sec} giây` : `${sec} giây`;
        return {
            ok: false,
            message: `⏳ Bạn vừa mới đào bới xong và đang nghỉ mệt! Hãy chờ **${timeStr}** nữa rồi tiếp tục tìm đồ nhé.`
        };
    }

    if (!userData.cooldowns) userData.cooldowns = {};
    userData.cooldowns.timdo = now + cooldownMs;
    userData.lastTimDo = now;
    if (!userData.inventory) userData.inventory = {};

    const todayKey = nowVN().toISOString().slice(0, 10);
    if (!userData.dailyTimDo || userData.dailyTimDo.dateKey !== todayKey) {
        userData.dailyTimDo = { dateKey: todayKey, count: 0, totalEstimatedValue: 0, alertSent: false };
    }

    if (count === 1 && !isFast) {
        // Tỷ lệ tìm đơn lẻ bình thường: 8% Truyền Thuyết, 20% Sử Thi, 35% Hiếm, 37% Thường
        const rand = Math.random();
        let chosenKey = 'do_co';
        if (rand < 0.08) chosenKey = 'do_co_4';
        else if (rand < 0.28) chosenKey = 'do_co_3';
        else if (rand < 0.63) chosenKey = 'do_co_2';
        else chosenKey = 'do_co';

        const pool = ARTIFACT_POOLS[chosenKey];
        const itemName = pool.items[Math.floor(Math.random() * pool.items.length)];
        userData.inventory[chosenKey] = (userData.inventory[chosenKey] || 0) + 1;
        userData.dailyTimDo.count += 1;
        userData.dailyTimDo.totalEstimatedValue += (pool.estVal || 5000);

        let warningNote = '';
        if (userData.dailyTimDo.totalEstimatedValue >= 5_000_000) {
            if (!userData.dailyTimDo.alertSent) {
                userData.dailyTimDo.alertSent = true;
                sendEconomyOwnerAlert(userId, guildId, userData.dailyTimDo.totalEstimatedValue, 5_000_000, userData.balance, { 'tim_do_uoc_tinh': userData.dailyTimDo.totalEstimatedValue, 'so_lan_tim': userData.dailyTimDo.count });
            }
            warningNote = `\n\n⚠️ **Nhắc nhở:** Hôm nay bạn đã tìm đồ đạt tổng giá trị trên **5,000,000 xu** (đã đào ${userData.dailyTimDo.count} lần)! Hãy chú ý giữ gìn sức khỏe nhé.`;
        }

        saveEconomy();

        const embed = new EmbedBuilder()
            .setColor(pool.color)
            .setTitle(`${pool.emoji} TÌM THẤY ĐỒ CỔ: ${pool.rarity.toUpperCase()}!`)
            .setDescription(
                `🎉 **${username}** đã lặn lội tìm kiếm và khai quật được:\n\n` +
                `🏺 **${itemName}**\n` +
                `• **Phẩm cấp:** ${pool.emoji} **${pool.rarity}**\n` +
                `• **Giá trị ước tính:** \`${pool.priceRange}\`\n\n` +
                `📦 Đã lưu vào kho đồ! Dùng \`mikho\` (hoặc \`mikho bán\`) để bán lấy xu làm giàu.\n` +
                `💡 *Mẹo: Dùng \`mitimnhanh [số_lần]\` để đào bới số lượng lớn liên tục!*${warningNote}`
            )
            .setThumbnail(avatarUrl)
            .setFooter({ text: `Cooldown: 60s • Hôm nay đã tìm: ${userData.dailyTimDo.count} lần • Bán đồ: mikho bán` })
            .setTimestamp();

        return { ok: true, embed };
    }

    // TÌM NHANH: Độ hiếm giảm bớt theo yêu cầu:
    // Truyền Thuyết: 2% (giảm từ 8%), Sử Thi: 10% (giảm từ 20%), Hiếm: 28% (giảm từ 35%), Thường: 60%
    const artifactTally = {
        do_co_4: { count: 0, items: [] },
        do_co_3: { count: 0, items: [] },
        do_co_2: { count: 0, items: [] },
        do_co:   { count: 0, items: [] }
    };
    let totalEstVal = 0;

    for (let i = 0; i < count; i++) {
        const rand = Math.random();
        let chosenKey = 'do_co';
        if (rand < 0.02) chosenKey = 'do_co_4';
        else if (rand < 0.12) chosenKey = 'do_co_3';
        else if (rand < 0.40) chosenKey = 'do_co_2';
        else chosenKey = 'do_co';

        const pool = ARTIFACT_POOLS[chosenKey];
        const itemName = pool.items[Math.floor(Math.random() * pool.items.length)];
        userData.inventory[chosenKey] = (userData.inventory[chosenKey] || 0) + 1;
        totalEstVal += (pool.estVal || 5000);

        artifactTally[chosenKey].count += 1;
        if (!artifactTally[chosenKey].items.includes(itemName)) {
            artifactTally[chosenKey].items.push(itemName);
        }
    }

    userData.dailyTimDo.count += count;
    userData.dailyTimDo.totalEstimatedValue += totalEstVal;

    let warningNote = '';
    if (userData.dailyTimDo.totalEstimatedValue >= 5_000_000) {
        if (!userData.dailyTimDo.alertSent) {
            userData.dailyTimDo.alertSent = true;
            sendEconomyOwnerAlert(userId, guildId, userData.dailyTimDo.totalEstimatedValue, 5_000_000, userData.balance, { 'tim_do_uoc_tinh': userData.dailyTimDo.totalEstimatedValue, 'so_lan_tim': userData.dailyTimDo.count });
        }
        warningNote = `\n\n⚠️ **Nhắc nhở:** Hôm nay bạn đã tìm đồ đạt tổng giá trị trên **5,000,000 xu**! Hãy chú ý giữ gìn sức khỏe nhé.`;
    }

    saveEconomy();

    let desc = `⛏️ **${username}** đã dẫn đầu đội khai quật tìm kiếm thần tốc **${count} lần** liên tiếp!\n\n`;
    desc += `**🏺 TỔNG KẾT ĐỒ CỔ KHAI QUẬT ĐƯỢC:**\n`;

    for (const key of ['do_co_4', 'do_co_3', 'do_co_2', 'do_co']) {
        const p = ARTIFACT_POOLS[key];
        const t = artifactTally[key];
        if (t.count > 0) {
            desc += `• ${p.emoji} **${p.rarity}**: \`x${t.count}\` *(Món tiêu biểu: ${t.items.slice(0, 2).join(', ')}${t.items.length > 2 ? '...' : ''})*\n`;
        }
    }

    desc += `\n💰 **Tổng giá trị ước tính:** \`~${totalEstVal.toLocaleString()} xu\``;
    desc += `\n📦 Tất cả đồ cổ đã được cất vào kho an toàn! Dùng \`mikho bán\` để bán lấy xu.`;
    desc += `\n\n⚖️ **Cân bằng:** *Độ hiếm khi tìm nhanh đã được giảm bớt để giữ cân bằng kinh tế.*`;
    desc += `\n⏳ **Thời gian chờ:** \`${count} phút\` (${count} lần tìm = ${count} phút hồi phục thể lực).${warningNote}`;

    const embed = new EmbedBuilder()
        .setColor(artifactTally.do_co_4.count > 0 ? 0xF1C40F : (artifactTally.do_co_3.count > 0 ? 0x9B59B6 : 0x3498DB))
        .setTitle(`🔍 KẾT QUẢ TÌM NHANH (${count} LẦN)`)
        .setDescription(desc)
        .setThumbnail(avatarUrl)
        .setFooter({ text: `Cooldown: ${count} phút (${count} lần x 1p) • Hôm nay đã tìm: ${userData.dailyTimDo.count} lần • Bán đồ: mikho bán` })
        .setTimestamp();

    return { ok: true, embed };
}

client.on('messageCreate', async (message) => {
    if (isTrapMessage(message, config.guilds?.[message.guild?.id])) return;
    if (message.author.bot || !message.guild) return;

    const userId = message.author.id;

    // AFK System Logic
    const userData = getUserData(userId);
    if (userData && userData.afk) {
        delete userData.afk;
        saveEconomy();
        message.reply({ content: `👋 Chào mừng trở lại ${message.author}, tôi đã tắt chế độ AFK của bạn.` }).catch(() => null);
    }
    
    if (message.mentions.users.size > 0) {
        message.mentions.users.forEach(user => {
            if (user.bot || user.id === userId) return;
            const tData = getUserData(user.id);
            if (tData && tData.afk) {
                message.reply({ content: `💤 **${user.tag}** hiện đang AFK.
📝 **Lý do:** ${tData.afk.reason}
⏱️ **Từ:** <t:${Math.floor(tData.afk.timestamp / 1000)}:R>` }).catch(() => null);
            }
        });
    }

    const chId = message.channel.id;
    const gConfig = getGuildConfig(message.guild.id);
    const serverPrefix = (gConfig.prefix || 'mi').toLowerCase();
    const args = message.content.trim().split(/ +/);
    const rawCommand = args[0].toLowerCase();
    
    // Bắt buộc tin nhắn phải bắt đầu bằng đúng tiền tố của server (mặc định: 'mi')
    // Nếu chỉ gõ chữ 'farm', 'shop' mà không có tiền tố 'mi' -> Bỏ qua, không nhận là lệnh.
    let command = '';
    if (rawCommand.startsWith(serverPrefix)) {
        command = `mi${rawCommand.slice(serverPrefix.length)}`;
    }

    // --- 0. TÍCH LŨY EXP LEVEL CHAT THEO SERVER (NẾU SERVER CÓ BẬT) ---
    {
        const lvSys = gConfig.levelSystem;
        if (lvSys && lvSys.enabled && !message.author.bot) {
            const award = awardChatXp(lvSys, message.author);
            if (award) {
                const prev = award.before;
                const prevLv = getLevelFromExp(prev);
                const newLv = getLevelFromExp(lvSys.users[message.author.id]);
                if (newLv > prevLv) {
                    const notifCh = lvSys.notifyChannelId
                        ? message.guild.channels.cache.get(lvSys.notifyChannelId)
                        : message.channel;
                    if (notifCh) {
                        const { level: lv, currentExp: ce, neededExp: ne } = getCurrentLevelExp(lvSys.users[message.author.id]);
                        notifCh.send({ embeds: [new EmbedBuilder()
                            .setColor(0xF1C40F)
                            .setTitle('⭐ Lên Cấp Chat Server!')
                            .setDescription(`🎉 Chúc mừng ${message.author}! Bạn đã đạt **Cấp ${lv}** trong server!\n\n${buildLevelBar(ce, ne)} ${ce}/${ne} EXP`)
                            .setThumbnail(message.author.displayAvatarURL())
                            .setTimestamp()
                        ]}).catch(() => null);
                    }
                }
                scheduleCommunitySave();
            }
        }
    }
    advanceDailyQuest(userId, 'chat', 1);

    // 🎵 MIMI BOT 100% MIỄN PHÍ TRỌN ĐỜI - KHÔNG GIỚI HẠN LỆNH PREFIX

    // --- A. LẮNG NGHE LỆNH GIẢI TRÍ VIẾT LIỀN (CÓ HỖ TRỢ VIẾT TẮT) ---

    if ((command === 'miannounce' || command === 'mithongbao') && (message.author.id === OWNER_ID || message.member?.permissions?.has(PermissionFlagsBits.Administrator))) {
        const channel = message.client.channels.cache.get('1527814721053655092') || await message.client.channels.fetch('1527814721053655092').catch(() => null);
        if (!channel) return message.reply('❌ Không tìm thấy kênh 1527814721053655092 (hoặc bot chưa có quyền xem kênh đó)');
        
        try {
            const v2Payload = buildComponentsV2Announcement();
            await channel.send(v2Payload);
            return message.reply('🚀 **Đã phát sóng thông báo bằng tính năng DISCORD COMPONENTS V2 NATIVE (Separator Type 14 + Flags 32768) thành công 100%!**');
        } catch (err) {
            console.error('❌ Lỗi gửi Components V2:', err);
            return message.reply(`❌ Lỗi gửi Components V2: ${err.message}`);
        }
    }

    // ==========================================
    // ➕ LỆNH THÊM XU: miadd | miaddxu (Chỉ Owner)
    // ==========================================
    if (command === 'miadd' || command === 'miaddxu' || command === 'miaddmoney') {
        if (message.author.id !== OWNER_ID) {
            return message.reply({ content: '🚫 Lệnh này chỉ dành riêng cho Owner của bot.', allowedMentions: { repliedUser: false } });
        }
        let targetUser = message.mentions.users.first();
        let amountStr = '';
        if (targetUser) {
            amountStr = args[2] || '';
        } else {
            targetUser = message.author;
            amountStr = args[1] || '';
        }

        const parseAmountHelper = (str) => {
            if (!str) return NaN;
            const clean = str.toLowerCase().replace(/,/g, '').trim();
            if (/^\d+$/.test(clean)) return parseInt(clean, 10);
            if (/^(\d+(\.\d+)?)k$/.test(clean)) return Math.floor(parseFloat(clean) * 1000);
            if (/^(\d+(\.\d+)?)(m|tr)$/.test(clean)) return Math.floor(parseFloat(clean) * 1000000);
            if (/^(\d+(\.\d+)?)(b|ty|tỷ)$/.test(clean)) return Math.floor(parseFloat(clean) * 1000000000);
            return NaN;
        };

        const amount = parseAmountHelper(amountStr);
        if (isNaN(amount) || amount <= 0) {
            return message.reply({ 
                content: `❌ Cú pháp không hợp lệ!\nVí dụ:\n• Thêm cho bản thân: \`${command} 500000\` hoặc \`${command} 5m\`\n• Thêm cho người khác: \`${command} @User 10m\``,
                allowedMentions: { repliedUser: false }
            });
        }

        const targetData = getUserData(targetUser.id);
        targetData.balance = (targetData.balance || 0) + amount;
        saveEconomy();

        return message.reply({
            content: `✅ Đã thêm **+${amount.toLocaleString()} xu** cho **${targetUser.username}**!\n💰 Số dư hiện tại: **${targetData.balance.toLocaleString()} xu**`,
            allowedMentions: { repliedUser: false }
        });
    }

    // ==========================================
    // 🧪 LỆNH TEST & UNTEST XU MAX (Chỉ Owner)
    // ==========================================
    if (command === 'mitest' || command === 'mitestxu' || command === 'mitestmax') {
        if (message.author.id !== OWNER_ID) {
            return message.reply({ content: '🚫 Lệnh này chỉ dành riêng cho Owner của bot.', allowedMentions: { repliedUser: false } });
        }
        const ownerData = getUserData(OWNER_ID);
        if (!ownerData.isTesting) {
            ownerData._preTestBalance = ownerData.balance || 100;
            ownerData.isTesting = true;
        }
        ownerData.balance = MAX_BALANCE;
        saveEconomy();
        return message.reply({
            content: `🧪 **Chế độ TEST MAX XU đã BẬT!**\n💰 Số dư hiện tại: **${MAX_BALANCE.toLocaleString()} xu**\n📦 Số dư trước đó (**${(ownerData._preTestBalance || 0).toLocaleString()} xu**) đã được lưu lại.\n💡 Gõ \`miuntest\` bất kỳ lúc nào để khôi phục số dư cũ và chơi như bình thường!`,
            allowedMentions: { repliedUser: false }
        });
    }

    if (command === 'miuntest' || command === 'miuntestxu') {
        if (message.author.id !== OWNER_ID) {
            return message.reply({ content: '🚫 Lệnh này chỉ dành riêng cho Owner của bot.', allowedMentions: { repliedUser: false } });
        }
        const ownerData = getUserData(OWNER_ID);
        if (ownerData._preTestBalance !== undefined) {
            ownerData.balance = ownerData._preTestBalance;
        } else if (ownerData.balance === MAX_BALANCE) {
            ownerData.balance = 100;
        }
        delete ownerData._preTestBalance;
        delete ownerData.isTesting;
        saveEconomy();
        return message.reply({
            content: `🎮 **Chế độ TEST đã TẮT!**\n💰 Đã khôi phục số dư về: **${ownerData.balance.toLocaleString()} xu** để chơi như bình thường.`,
            allowedMentions: { repliedUser: false }
        });
    }

    // ==========================================
    // 🔄 LỆNH RESET XU, XP, ĐẤT (Chỉ Owner)
    // ==========================================
    if (command === 'mireset' || command === 'miresetxu' || command === 'miresetxp' || command === 'miresetdat') {
        if (message.author.id !== OWNER_ID) {
            return message.reply({ content: '🚫 Lệnh này chỉ dành riêng cho Owner của bot.', allowedMentions: { repliedUser: false } });
        }

        let type = 'all';
        let targetUser = message.mentions.users.first();
        let targetStr = args[1] ? args[1].toLowerCase() : '';

        if (command === 'miresetxu') type = 'xu';
        else if (command === 'miresetxp') type = 'xp';
        else if (command === 'miresetdat') type = 'dat';
        else {
            if (['xu', 'money', 'coin'].includes(targetStr)) {
                type = 'xu';
                targetUser = message.mentions.users.first() || (args[2] === 'all' ? 'all' : (args[2] === 'me' ? message.author : null));
            } else if (['xp', 'level', 'lv'].includes(targetStr)) {
                type = 'xp';
                targetUser = message.mentions.users.first() || (args[2] === 'all' ? 'all' : (args[2] === 'me' ? message.author : null));
            } else if (['dat', 'đất', 'farm', 'ruong'].includes(targetStr)) {
                type = 'dat';
                targetUser = message.mentions.users.first() || (args[2] === 'all' ? 'all' : (args[2] === 'me' ? message.author : null));
            } else if (targetStr === 'all') {
                type = 'all';
                targetUser = 'all';
            } else {
                targetUser = targetUser || message.author;
            }
        }

        if (!targetUser) targetUser = message.author;

        if (targetUser === 'all' || args[1] === 'all' || args[2] === 'all') {
            let count = 0;
            for (const uid in economyData) {
                if (type === 'xu' || type === 'all') economyData[uid].balance = 0;
                if (type === 'xp' || type === 'all') { economyData[uid].xp = 0; economyData[uid].level = 0; }
                if (type === 'dat' || type === 'all') {
                    if (economyData[uid].farm) {
                        economyData[uid].farm.plotsCount = 1;
                        economyData[uid].farm.plots = [{ id: 0, crop: null, plantedAt: 0, waterCount: 0, lastWateredAt: 0, withered: false }];
                        economyData[uid].farm.inventory = { seeds: {}, harvest: {} };
                    }
                }
                count++;
            }
            saveEconomy();
            return message.reply({
                content: `✅ Đã reset **${type.toUpperCase()}** của toàn bộ **${count} người dùng** (áp dụng cả Owner)!`,
                allowedMentions: { repliedUser: false }
            });
        }

        const tData = getUserData(targetUser.id);
        let info = [];
        if (type === 'xu' || type === 'all') {
            const old = tData.balance || 0;
            tData.balance = 0;
            info.push(`💰 Xu: **${old.toLocaleString()}** → **0**`);
        }
        if (type === 'xp' || type === 'all') {
            const oldLv = tData.level || 0;
            tData.xp = 0;
            tData.level = 0;
            info.push(`⭐ Cấp: **Level ${oldLv}** → **Level 0**`);
        }
        if (type === 'dat' || type === 'all') {
            const farm = getFarmData(targetUser.id);
            farm.plotsCount = 1;
            farm.plots = [{ id: 0, crop: null, plantedAt: 0, waterCount: 0, lastWateredAt: 0, withered: false }];
            farm.inventory = { seeds: {}, harvest: {} };
            info.push(`🌾 Đất: Về 1 ô mặc định, xóa nông sản`);
        }
        saveEconomy();
        return message.reply({
            content: `✅ Đã reset **${type.toUpperCase()}** của **${targetUser.username}** (\`${targetUser.id}\`):\n${info.join('\n')}`,
            allowedMentions: { repliedUser: false }
        });
    }

    // ==========================================
    // 📢 THÔNG BÁO LIÊN SERVER: chỉ chủ sở hữu bot có quyền phát.
    // ==========================================
    if (command === "mibroadcast" || command === "mithongbaoliensv") {
        if (!isBotOwner(message.author.id)) return message.reply({ content: '🚫 Chỉ chủ sở hữu bot được phát thông báo liên server.', allowedMentions: { repliedUser: false } });
        
        broadcastDrafts.set(message.author.id, { embeds: [], pingEveryone: false });

        // Initial render logic will be handled by renderBroadcastBuilder

        return renderBroadcastBuilder(message, broadcastDrafts.get(message.author.id));

    }
    // ==========================================
    // ⏰ LỆNH ĐẶT LỊCH NHẮC NHỞ: minhac | midatlich
    // ==========================================
    if (command === 'minhac' || command === 'midatlich' || command === 'miremind' || command === 'minhacnho') {
        const sub = args[1] ? args[1].toLowerCase() : '';
        if (sub === 'list' || sub === 'danhsach') {
            const userRems = reminders.filter(r => r.userId === userId);
            if (userRems.length === 0) {
                return message.reply({ content: 'ℹ️ Bạn hiện không có lịch nhắc nhở nào đang chờ.', allowedMentions: { repliedUser: false } });
            }
            const listEmbed = new EmbedBuilder()
                .setColor('#F1C40F')
                .setTitle(`⏰ DANH SÁCH LỊCH NHẮC CỦA BẠN (${userRems.length})`)
                .setDescription(
                    userRems.map((r, i) => 
                        `**${i + 1}.** \`${r.id}\` — <t:${Math.floor(r.remindAt / 1000)}:R>\n> 📝 ${r.content}`
                    ).join('\n\n') + '\n\n💡 *Dùng `minhac xoa <ID>` để hủy lịch nhắc.*'
                );
            return message.reply({ embeds: [listEmbed], allowedMentions: { repliedUser: false } });
        }

        if (sub === 'xoa' || sub === 'huy' || sub === 'cancel' || sub === 'delete') {
            const targetId = args[2];
            if (!targetId) {
                return message.reply({ content: `❌ Vui lòng nhập ID nhắc nhở cần xóa!\nVí dụ: \`${command} xoa rem_xyz\``, allowedMentions: { repliedUser: false } });
            }
            const idx = reminders.findIndex(r => r.id === targetId && (r.userId === userId || message.author.id === OWNER_ID));
            if (idx === -1) {
                return message.reply({ content: `❌ Không tìm thấy lịch nhắc có ID \`${targetId}\` thuộc quyền của bạn.`, allowedMentions: { repliedUser: false } });
            }
            const removed = reminders.splice(idx, 1)[0];
            if (activeReminderTimeouts.has(removed.id)) {
                clearLongTimeout(activeReminderTimeouts.get(removed.id));
                activeReminderTimeouts.delete(removed.id);
            }
            saveReminders();
            return message.reply({ content: `✅ Đã hủy thành công lịch nhắc \`${removed.id}\`!`, allowedMentions: { repliedUser: false } });
        }

        const timeStr = args[1];
        const contentStr = args.slice(2).join(' ');
        if (!timeStr || !contentStr) {
            return message.reply({
                content: `❌ Cú pháp không đúng!\nVí dụ:\n• \`${command} 10m Đi nấu cơm\`\n• \`${command} 1h30m Họp nhóm dự án\`\n• \`${command} 1d Sinh nhật bạn\`\n• \`${command} list\` (Xem danh sách)\n• \`${command} xoa <id>\` (Hủy lịch)`,
                allowedMentions: { repliedUser: false }
            });
        }

        const durationMs = parseDuration(timeStr);
        if (!durationMs || durationMs < 5000) {
            return message.reply({ content: '❌ Thời gian không hợp lệ! Vui lòng nhập tối thiểu 5 giây (Ví dụ: `10m`, `1h`, `30s`, `2d`).', allowedMentions: { repliedUser: false } });
        }
        if (durationMs > 30 * 24 * 60 * 60 * 1000) {
            return message.reply({ content: '❌ Thời gian hẹn tối đa là 30 ngày!', allowedMentions: { repliedUser: false } });
        }

        const remId = `rem_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const rem = {
            id: remId,
            userId: userId,
            channelId: message.channel.id,
            guildId: message.guild.id,
            content: contentStr,
            createdAt: Date.now(),
            remindAt: Date.now() + durationMs
        };

        reminders.push(rem);
        saveReminders();
        scheduleReminder(rem);

        const remContainer = new ContainerBuilder()
            .setAccentColor(0xF1C40F)
            .addTextDisplayComponents(
                new TextDisplayBuilder().setContent(
                    `## ⏰ Đã Đặt Lịch Nhắc Thành Công!\n` +
                    `> 👤 **Người nhận:** ${message.author}\n` +
                    `> ⏱️ **Thời gian hẹn:** <t:${Math.floor(rem.remindAt / 1000)}:R> (<t:${Math.floor(rem.remindAt / 1000)}:F>)\n` +
                    `> 📝 **Nội dung:** ${contentStr}\n\n` +
                    `-# 🆔 ID: \`${remId}\` • Gõ \`minhac list\` hoặc \`minhac xoa ${remId}\` để quản lý`
                )
            );

        return message.reply({ components: [remContainer], flags: MessageFlags.IsComponentsV2, allowedMentions: { repliedUser: false } });
    }

    // ==========================================
    // 🚫 LỆNH BAN/UNBAN MINIGAME: mibanmg | miunbanmg (Admin & Owner)
    // ==========================================
    
    // ==========================================
    // 📩 LỆNH CẢNH BÁO BẰNG CƠM: miwarn
    // ==========================================
    if (command === 'miwarn') {
        const isOwner = message.author.id === OWNER_ID ||
                        (client.application?.owner && (
                            client.application.owner.id === message.author.id ||
                            client.application.owner.members?.has?.(message.author.id)
                        ));
        if (!isOwner) {
            return message.reply({ content: '❌ Lệnh này chỉ dành cho Owner hệ thống.', allowedMentions: { repliedUser: false } });
        }
        if (args.length < 3) {
            return message.reply({ content: '❌ Cú pháp: `miwarn @user/ID [lý_do]`', allowedMentions: { repliedUser: false } });
        }
        const targetId = message.mentions.users.first()?.id || args[1];
        const reason = args.slice(2).join(' ');
        try {
            const user = await client.users.fetch(targetId);
            await user.send(`⚠️ **CẢNH BÁO TỪ QUẢN TRỊ VIÊN HỆ THỐNG MIMI BOT:**\nBạn đã nhận được một lời nhắc nhở.\n> **Lý do:** ${reason}`);
            return message.reply({ content: `✅ Đã gửi cảnh báo thành công tới **${user.tag}**.`, allowedMentions: { repliedUser: false } });
        } catch (e) {
            return message.reply({ content: `❌ Không thể gửi tin nhắn cho người dùng này (có thể họ đã tắt DM hoặc chặn Bot).`, allowedMentions: { repliedUser: false } });
        }
    }

    // ==========================================
    // 💰 LỆNH THU THUẾ NHÂN HỆ SỐ: mithuthue
    // ==========================================
    if (command === 'mithuthue') {
        const isOwner = message.author.id === OWNER_ID ||
                        (client.application?.owner && (
                            client.application.owner.id === message.author.id ||
                            client.application.owner.members?.has?.(message.author.id)
                        ));
        if (!isOwner) {
            return message.reply({ content: '❌ Lệnh này chỉ dành cho Owner hệ thống.', allowedMentions: { repliedUser: false } });
        }
        const multiplier = parseFloat(args[1]);
        if (isNaN(multiplier) || multiplier <= 0) {
            return message.reply({ content: '❌ Cú pháp: `mithuthue [hệ_số]`. Ví dụ: `mithuthue 1` (thu 10%), `mithuthue 2` (thu 20%).', allowedMentions: { repliedUser: false } });
        }
        const percentage = Math.min(10 * multiplier, 100) / 100; // max 100%
        let totalDeducted = 0;
        let count = 0;
        for (const uid in economyData) {
            if (economyData[uid] && economyData[uid].balance > 0) {
                const tax = Math.floor(economyData[uid].balance * percentage);
                if (tax > 0) {
                    economyData[uid].balance -= tax;
                    totalDeducted += tax;
                    count++;
                }
            }
        }
        saveEconomy();
        return message.reply({ content: `✅ Đã thu thuế **${(percentage*100).toFixed(1)}%** từ **${count}** người dùng.\nTổng thuế thu được: **${totalDeducted.toLocaleString()} xu**.`, allowedMentions: { repliedUser: false } });
    }
if (command === 'mibanminigame' || command === 'mibanmg') {
        const isOwner = message.author.id === OWNER_ID ||
                        (client.application?.owner && (
                            client.application.owner.id === message.author.id ||
                            client.application.owner.members?.has?.(message.author.id)
                        ));

        if (message.guild?.id !== HOME_GUILD_ID) {
            return message.reply({ content: '🚫 Lệnh này chỉ được phép sử dụng trong Máy Chủ Hỗ Trợ của bot!', allowedMentions: { repliedUser: false } });
        }

        if (!isOwner) {
            return message.reply({ content: '🚫 Lệnh này chỉ dành riêng cho Owner của bot.', allowedMentions: { repliedUser: false } });
        }

        if (args[1] === 'list' || args[1] === 'danhsach') {
            const bannedList = Object.entries(economyData).filter(([_, d]) => d && d.minigameBan && d.minigameBan.banned);
            if (bannedList.length === 0) {
                return message.reply({ content: 'ℹ️ Hiện không có người dùng nào bị cấm chơi minigame.', allowedMentions: { repliedUser: false } });
            }
            const banListEmbed = new EmbedBuilder()
                .setColor('#E74C3C')
                .setTitle(`🚫 DANH SÁCH BỊ CẤM MINIGAME (${bannedList.length})`)
                .setDescription(
                    bannedList.map(([uid, d], i) => {
                        let str = `**${i + 1}.** <@${uid}> (\`${uid}\`)
> 📌 Lý do: ${d.minigameBan.reason || 'Vi phạm quy định'}
> 🔢 Cấp bậc: Lần ${d.minigameBan.banLevel || 1}/10
> ⏱️ Ngày cấm: <t:${Math.floor((d.minigameBan.bannedAt || Date.now()) / 1000)}:f>`;
                        if (d.minigameBan.expiresAt) {
                            str += `\n> ⏳ Hết hạn: <t:${Math.floor(d.minigameBan.expiresAt / 1000)}:R>`;
                        } else {
                            str += `\n> ⏳ Hết hạn: ❌ Vĩnh viễn`;
                        }
                        return str;
                    }).join('\n\n')
                );
            return message.reply({ embeds: [banListEmbed], allowedMentions: { repliedUser: false } });
        }

        let targetId = null;
        let targetUsername = null;

        const mentioned = message.mentions.users.first();
        let reasonParts = [];
        if (mentioned) {
            targetId = mentioned.id;
            targetUsername = mentioned.username;
            reasonParts = args.slice(2);
        } else if (args[1] && /^\d{17,20}$/.test(args[1])) {
            targetId = args[1];
            try {
                const fetched = await client.users.fetch(targetId);
                targetUsername = fetched ? fetched.username : targetId;
            } catch {
                targetUsername = targetId;
            }
            reasonParts = args.slice(2);
        }

        if (!targetId) {
            return message.reply({ 
                content: `❌ Vui lòng tag người cần cấm minigame hoặc nhập User ID!\nCú pháp: \`${command} @User [thời_gian] [lý do]\` hoặc \`${command} [UserID] [thời_gian] [lý do]\`\n(Để trống thời gian = tự động tính theo cấp bậc: Lần 1 = 1 ngày, Lần 2 = 2 ngày...)\nXem danh sách: \`${command} list\``, 
                allowedMentions: { repliedUser: false } 
            });
        }
        
        let durationMs = null;
        if (reasonParts.length > 0) {
            const parsed = parseDuration(reasonParts[0]);
            if (parsed > 0) {
                durationMs = parsed;
                reasonParts.shift();
            }
        }
        const reason = reasonParts.join(' ') || 'Vi phạm quy định giải trí (Ban thủ công)';

        const banResult = applyMinigameBan(targetId, reason, durationMs, message.author, message.guild?.name, message.guild?.id);

        let timeNotice = '';
        if (banResult.isPermanent) {
            timeNotice = '❌ **VĨNH VIỄN** (Đã đủ 10 lần vi phạm trong tháng)';
        } else if (durationMs) {
            timeNotice = `trong một khoảng thời gian (Lần ${banResult.banCount}/10)`;
        } else {
            timeNotice = `trong **${banResult.banCount} ngày** (Cấp bậc: Lần ${banResult.banCount}/10)`;
        }

        return message.reply({
            content: `✅ Đã **CẤM** người dùng **${targetUsername}** (\`${targetId}\`) tham gia minigame ${timeNotice}!\n📌 **Lý do:** ${reason}\n🔢 **Lần ban thứ:** ${banResult.banCount}/10 trong tháng này.\n💌 *Đã gửi DM và ghi log vào kênh quản trị.*`,
            allowedMentions: { repliedUser: false }
        });
    }

    if (command === 'miunbanminigame' || command === 'miunbanmg') {
        const isOwner = message.author.id === OWNER_ID ||
                        (client.application?.owner && (
                            client.application.owner.id === message.author.id ||
                            client.application.owner.members?.has?.(message.author.id)
                        ));

        if (message.guild?.id !== HOME_GUILD_ID) {
            return message.reply({ content: '🚫 Lệnh này chỉ được phép sử dụng trong Máy Chủ Hỗ Trợ của bot!', allowedMentions: { repliedUser: false } });
        }

        if (!isOwner) {
            return message.reply({ content: '🚫 Lệnh này chỉ dành riêng cho Owner của bot.', allowedMentions: { repliedUser: false } });
        }

        let targetId = null;
        let targetUsername = null;

        const mentioned = message.mentions.users.first();
        if (mentioned) {
            targetId = mentioned.id;
            targetUsername = mentioned.username;
        } else if (args[1] && /^\d{17,20}$/.test(args[1])) {
            targetId = args[1];
            try {
                const fetched = await client.users.fetch(targetId);
                targetUsername = fetched ? fetched.username : targetId;
            } catch {
                targetUsername = targetId;
            }
        }

        if (!targetId) {
            return message.reply({ 
                content: `❌ Vui lòng tag người cần gỡ cấm minigame hoặc nhập User ID!\nCú pháp: \`${command} @User\` hoặc \`${command} [UserID]\``, 
                allowedMentions: { repliedUser: false } 
            });
        }

        const uData = getUserData(targetId);
        if (uData.minigameBan) {
            delete uData.minigameBan;
            flushEconomy();
        }

        await sendMinigameBanNotice(targetId, false, '', message.author, message.guild?.name, null, null, message.guild?.id);

        const curCount = uData?.banHistory?.count || 0;
        return message.reply({
            content: `✅ Đã **GỠ CẤM** minigame cho người dùng **${targetUsername}** (\`${targetId}\`). Người này hiện có thể chơi lại bình thường!\n📊 **Lịch sử tháng này:** ${curCount}/10 lần (Nếu tái phạm sẽ tính tiếp cấp bậc +1).\n📬 *Đã gửi DM và ghi log vào kênh quản trị.*`,
            allowedMentions: { repliedUser: false }
        });
    }

    // ==========================================
    // 📖 LỆNH TRỢ GIÚP: mihelp
    // ==========================================
    if (command === 'mihelp') {
        const selectMenu = new StringSelectMenuBuilder()
            .setCustomId('help_select')
            .setPlaceholder('📖 Khám phá 17 nhóm tính năng của Mimi')
            .addOptions(
                new StringSelectMenuOptionBuilder().setLabel('Khởi Tạo Hệ Thống').setDescription('Lệnh /setup và /resetsetup để khởi tạo server').setValue('help_setup').setEmoji('⚙️'),
                new StringSelectMenuOptionBuilder().setLabel('Xác Thực Thành Viên (Verify)').setDescription('Bảo vệ máy chủ với tính năng Verify').setValue('help_verify').setEmoji('🛡️'),
                new StringSelectMenuOptionBuilder().setLabel('Quản Lý Server & Mod').setDescription('Avatar, Emoji, Xóa tin nhắn, Kick, Ban, Mute').setValue('help_mod').setEmoji('⚔️'),
                new StringSelectMenuOptionBuilder().setLabel('Tiện Ích Thành Viên (AFK, v.v)').setDescription('Các lệnh cá nhân như /afk').setValue('help_utility').setEmoji('🛠️'),
                new StringSelectMenuOptionBuilder().setLabel('Hệ Thống Giveaway').setDescription('Tạo kênh và tổ chức giveaway tặng quà').setValue('help_giveaway').setEmoji('🎁'),
                new StringSelectMenuOptionBuilder().setLabel('Phòng Thoại Tự Động (Voice Room)').setDescription('Hệ thống tạo phòng thoại riêng tư tự động').setValue('help_voiceroom').setEmoji('🔊'),
                new StringSelectMenuOptionBuilder().setLabel('Hệ Thống Kinh Tế & Nông Trại').setDescription('Farm, Gieo hạt, Tưới cây, Mua đất, Siêu thị, Daily...').setValue('help_economy').setEmoji('💰'),
                new StringSelectMenuOptionBuilder().setLabel('Trò Chơi Giải Trí & Casino').setDescription('Coin Flip, Tài Xỉu, Bầu Cua, Slot, Blackjack...').setValue('help_game').setEmoji('🎰'),
                new StringSelectMenuOptionBuilder().setLabel('Hệ Thống Nghe Nhạc').setDescription('Phát nhạc từ YouTube, Spotify, Soundcloud...').setValue('help_music').setEmoji('🎵'),
                new StringSelectMenuOptionBuilder().setLabel('Ủng Hộ Bot').setDescription('Thông tin donate & mã QR chuyển khoản duy trì bot').setValue('help_donate').setEmoji('☕'),
                new StringSelectMenuOptionBuilder().setLabel('Lời Chào Thành Viên Mới').setDescription('Tùy chỉnh lời chào cho thành viên mới').setValue('help_welcome').setEmoji('👋'),
                new StringSelectMenuOptionBuilder().setLabel('Ticket Hỗ Trợ').setDescription('Mở, tiếp nhận và lưu trữ ticket').setValue('help_ticket').setEmoji('🎫'),
                new StringSelectMenuOptionBuilder().setLabel('Vai Trò Bằng Biểu Cảm').setDescription('Thiết lập vai trò với reaction emoji').setValue('help_reaction').setEmoji('🎭'),
                new StringSelectMenuOptionBuilder().setLabel('Chấm Công').setDescription('Vào ca, ra ca và báo cáo').setValue('help_attendance').setEmoji('🕒'),
                new StringSelectMenuOptionBuilder().setLabel('Thông Báo Quản Trị').setDescription('Gửi thông báo cho máy chủ').setValue('help_admin').setEmoji('📢'),
                new StringSelectMenuOptionBuilder().setLabel('Góp Ý Cộng Đồng').setDescription('Thiết lập và gửi góp ý').setValue('help_feedback').setEmoji('📬'),
                new StringSelectMenuOptionBuilder().setLabel('Bảng Thông Tin').setDescription('Gửi bảng nội dung, hình ảnh và liên kết').setValue('help_embed').setEmoji('📝')
            );

        const row = new ActionRowBuilder().addComponents(selectMenu);
        return message.reply(buildHelpOverview({ avatarUrl: client.user.displayAvatarURL(), rows: [row] })).catch(() => null);
    }

    // ==========================================
    // 🛡️ CHẶN NGƯỜI DÙNG BỊ CẤM MINIGAME & KINH TẾ
    // ==========================================
    const MINIGAME_COMMANDS = new Set([
        'midaily', 'mid',
        'migive', 'mig', `${serverPrefix}give`,
        'mibannongsan', 'mibns',
        'mikethon', 'milyhon', 'lyhon',
        'micf', 'micoinflip', `${serverPrefix}cf`, `${serverPrefix}coinflip`,
        'mid6', 'mixucxac', `${serverPrefix}dice`,
        'mitx', 'mitaixiu', `${serverPrefix}tx`, `${serverPrefix}taixiu`,
        'mig3', 'midoanso', `${serverPrefix}guess`,
        'mibc', 'mibaucua',
        'mikbg', 'mikeobuagiay',
        'misl', 'mislot', `${serverPrefix}sl`,
        'mixd', 'mixocdia', `${serverPrefix}xd`, `${serverPrefix}xocdia`,
        'mibj', 'miblackjack',
        'midao', 'midaokimcuong', 'mimines', 'mimine', `${serverPrefix}dao`, `${serverPrefix}daokimcuong`, `${serverPrefix}mines`, `${serverPrefix}mine`,
        'micaothap', 'mict', `${serverPrefix}caothap`, `${serverPrefix}ct`
    ]);

    if (MINIGAME_COMMANDS.has(command) || MINIGAME_COMMANDS.has(rawCommand)) {
        const banInfo = isMinigameBanned(userId);
        if (banInfo) {
            return message.reply({
                content: `🚫 **BẠN ĐÃ BỊ CẤM THAM GIA MINIGAME & TÍNH NĂNG KINH TẾ!**\n📝 **Lý do:** ${banInfo.reason || 'Vi phạm quy định giải trí'}\n⏱️ **Thời điểm cấm:** <t:${Math.floor((banInfo.bannedAt || Date.now()) / 1000)}:f>\n👑 *Vui lòng liên hệ Quản trị viên / Owner bot nếu có khiếu nại.*`,
                allowedMentions: { repliedUser: false }
            });
        }
    }

    if (command === 'midaily' || command === 'mid') {
        const userData = getUserData(userId);
        const nowMs = Date.now();
        const cooldown = 24 * 60 * 60 * 1000;

        if (userData.lastDailyTimestamp && nowMs - userData.lastDailyTimestamp < cooldown) {
            const remain = cooldown - (nowMs - userData.lastDailyTimestamp);
            const h = Math.floor(remain / 3600000);
            const m = Math.floor((remain % 3600000) / 60000);
            return message.reply({ content: `❌ Bạn đã điểm danh rồi, hãy quay lại sau **${h} giờ ${m} phút**!`, allowedMentions: { repliedUser: false } });
        }

        const reward = 1000;
        userData.balance += reward;
        recordEconomyIncome(userId, message.guild?.id, reward, 'daily');
        userData.lastDailyTimestamp = nowMs;
        const quest = advanceDailyQuest(userId, 'daily', 1);
        saveEconomy();

        return message.reply({ content: `🎁 **${message.author.username}** điểm danh thành công và nhận được **+${reward.toLocaleString()} xu**!\n\n${dailyQuestText(quest)}`, allowedMentions: { repliedUser: false } });
    }

    if (command === 'minhiemvu' || command === 'miquest') {
        const quest = ensureDailyQuest(userId);
        if (['nhan', 'claim', 'nhanthuong'].includes(String(args[1] || '').toLowerCase())) {
            const result = claimDailyQuest(userId, message.guild?.id);
            if (!result.ok) return message.reply({ content: `❌ ${result.message}\n\n${dailyQuestText(result.quest)}`, allowedMentions: { repliedUser: false } });
            return message.reply({ content: `🎉 Bạn đã nhận **+${result.reward.toLocaleString()} xu** từ nhiệm vụ hôm nay!\n\n${dailyQuestText(result.quest)}`, allowedMentions: { repliedUser: false } });
        }
        return message.reply({ content: dailyQuestText(quest) + '\n\nDùng `minhiemvu nhan` khi hoàn thành để nhận thưởng.', allowedMentions: { repliedUser: false } });
    }

    // ==========================================
    // 🌾 LỆNH NÔNG TRẠI: mifarm | minongtrai
    // ==========================================
    if (command === 'mifarm' || command === 'minongtrai') {
        const userData = getUserData(userId);
        const payload = buildFarmPayload(message.author, userData);
        return message.reply(payload);
    }

    // 💧 LỆNH TƯỚI CÂY: mituoicay | mituoi
    if (command === 'mituoicay' || command === 'mituoi') {
        const userData = getUserData(userId);
        const farm = getFarmData(userId);
        const now = Date.now();
        let wateredCount = 0;
        let waitingCount = 0;
        let witheredCount = 0;
        let readyHarvestCount = 0;

        farm.plots.forEach(plot => {
            if (!plot.crop) return;
            updatePlotStatus(plot);
            if (plot.withered) { witheredCount++; return; }
            if (plot.waterCount >= 3) { readyHarvestCount++; return; }

            const cropInfo = FARM_CROPS[plot.crop];
            if (!cropInfo) return;

            if (plot.waterCount === 0) {
                plot.waterCount = 1;
                plot.lastWateredAt = now;
                wateredCount++;
            } else {
                const elapsed = now - plot.lastWateredAt;
                if (elapsed >= cropInfo.waterCooldownMs) {
                    plot.waterCount += 1;
                    plot.lastWateredAt = now;
                    wateredCount++;
                } else {
                    waitingCount++;
                }
            }
        });

        if (wateredCount > 0) {
            saveEconomy();
            return message.reply(`💧 Bạn đã tưới nước thành công cho **${wateredCount} ô cây**! Hãy nhớ tưới đúng giờ để cây không bị héo nhé.`);
        } else if (waitingCount > 0) {
            return message.reply(`⏳ Các ô cây của bạn đang hút nước và chưa đến lượt tưới tiếp! Gõ \`mifarm\` để xem thời gian chờ.`);
        } else if (readyHarvestCount > 0) {
            return message.reply(`🌾 Cây đã chín rộ rồi! Hãy gõ \`mithuhoach\` hoặc \`mifarm\` để thu hoạch lấy xu ngay.`);
        } else if (witheredCount > 0) {
            return message.reply(`🥀 Các ô cây đã bị khô héo do không được tưới đúng hạn! Hãy vào \`mifarm\` để dọn cỏ và gieo mầm mới.`);
        } else {
            return message.reply(`🌱 Bạn chưa gieo hạt giống nào! Hãy vào \`mifarm\` hoặc \`mishop\` để mua hạt giống.`);
        }
    }

    // 🌾 LỆNH THU HOẠCH: mithuhoach | mith
    if (command === 'mithuhoach' || command === 'mith') {
        const userData = getUserData(userId);
        const farm = getFarmData(userId);
        let harvestedCrops = [];
        let totalCoins = 0;

        farm.plots.forEach((plot) => {
            if (!plot.crop) return;
            updatePlotStatus(plot);
            if (!plot.withered && plot.waterCount >= 3) {
                const cropInfo = FARM_CROPS[plot.crop];
                if (cropInfo) {
                    harvestedCrops.push(`${cropInfo.emoji} **${cropInfo.name}** (+${cropInfo.harvestPrice.toLocaleString()} xu)`);
                    totalCoins += cropInfo.harvestPrice;
                }
                plot.crop = null;
                plot.waterCount = 0;
                plot.plantedAt = null;
                plot.lastWateredAt = null;
                plot.withered = false;
            }
        });

        if (harvestedCrops.length > 0) {
            userData.balance += totalCoins;
            recordEconomyIncome(userId, message.guild?.id, totalCoins, 'farm_harvest');
            advanceDailyQuest(userId, 'harvest', 1);
            saveEconomy();
            return message.reply(
                `🎉 **BỘI THU RỒI!** Bạn đã thu hoạch thành công:\n` +
                harvestedCrops.join('\n') +
                `\n💰 **Tổng thu nhập:** \`+${totalCoins.toLocaleString()} xu\` (Số dư mới: \`${userData.balance.toLocaleString()} xu\`)`
            );
        } else {
            return message.reply('🌾 Hiện chưa có ô cây nào chín rộ để thu hoạch! Hãy vào `mifarm` kiểm tra.');
        }
    }

    // 🧺 LỆNH BÁN NÔNG SẢN: mibannongsan | mibns
    if (command === 'mibannongsan' || command === 'mibns') {
        const userData = getUserData(userId);
        const farm = getFarmData(userId);
        let totalSold = 0;
        let totalCoins = 0;
        let details = [];

        for (const cropId in farm.inventory.harvest) {
            const count = farm.inventory.harvest[cropId] || 0;
            if (count > 0 && FARM_CROPS[cropId]) {
                const price = count * FARM_CROPS[cropId].harvestPrice;
                totalCoins += price;
                totalSold += count;
                details.push(`${FARM_CROPS[cropId].emoji} **${count}x ${FARM_CROPS[cropId].name}** → \`${price.toLocaleString()} xu\``);
                farm.inventory.harvest[cropId] = 0;
            }
        }

        if (totalSold > 0) {
            userData.balance += totalCoins;
            addTransaction(userId, 'in', totalCoins, 'Bán nông sản');
            recordEconomyIncome(userId, message.guild?.id, totalCoins, 'farm_sell');
            saveEconomy();
            return message.reply(
                `🧺 **ĐÃ BÁN NÔNG SẢN TRONG KHO!**\n` +
                details.join('\n') +
                `\n💰 **Thu về:** \`+${totalCoins.toLocaleString()} xu\` (Số dư: \`${userData.balance.toLocaleString()} xu\`)`
            );
        } else {
            return message.reply('🧺 Kho nông sản của bạn đang trống! Hãy trồng cây và thu hoạch để có nông sản bán.');
        }
    }

    // 🛒 LỆNH CỬA HÀNG: mishop | mis
    if (command === 'mishop' || command === 'mis') {
        const userData = getUserData(userId);
        const farm = getFarmData(userId);
        const nextPlot = farm.plots.length + 1;
        const nextPlotPrice = PLOT_UPGRADE_PRICES[nextPlot] || 0;

        const shopEmbed = new EmbedBuilder()
            .setColor('#F1C40F')
            .setTitle('🛒 SIÊU THỊ MIMI BOT')
            .setDescription(
                `Chào mừng **${message.author.username}** đến với siêu thị tổng hợp!\n` +
                `💰 **Số dư của bạn:** \`${userData.balance.toLocaleString('en-US')} xu\`\n\n` +
                `🌱 **1. HẠT GIỐNG NÔNG TRẠI:**\n` +
                `• 🌾 **Hạt Lúa Mì** — \`500 xu\` *(Tưới 3p/lần | Thu hoạch: 2,000 xu)*\n` +
                `• 🍅 **Hạt Cà Chua** — \`2,000 xu\` *(Tưới 10p/lần | Thu hoạch: 8,000 xu)*\n` +
                `• 🌽 **Hạt Bắp Ngô** — \`5,000 xu\` *(Tưới 20p/lần | Thu hoạch: 20,000 xu)*\n` +
                `• 🍓 **Hạt Dâu Tây** — \`15,000 xu\` *(Tưới 45p/lần | Thu hoạch: 65,000 xu)*\n` +
                `• 🍉 **Hạt Dưa Hấu** — \`40,000 xu\` *(Tưới 90p/lần | Thu hoạch: 180,000 xu)*\n` +
                `• 🌟 **Cây Tiền Vàng** — \`100,000 xu\` *(Tưới 180p/lần | Thu hoạch: 450,000 xu)*\n\n` +
                `🏡 **2. MỞ RỘNG Ô ĐẤT:**\n` +
                `• Ô hiện tại: \`${farm.plots.length}/${MAX_FARM_PLOTS} ô\`\n` +
                `• Mua thêm Ô thứ **${nextPlot <= MAX_FARM_PLOTS ? nextPlot : 'MAX'}**: ` +
                (nextPlot <= MAX_FARM_PLOTS ? `\`${nextPlotPrice.toLocaleString()} xu\`` : `*(Đã đạt tối đa)*`) + `\n\n` +
                `💍 **3. VẬT PHẨM ĐẶC BIỆT:**\n` +
                `• 🎣 **Cần Câu (10 lần)** — \`10,000 xu\` *(Dùng câu cá \`micaoca\`, câu nhanh \`micaonhanh [số_lần]\`)*\n` +
                `• 💍 **Nhẫn Cưới** — \`1,000,000 xu\` *(Dùng cầu hôn \`mikethon @user\`)*\n` +
                `• 🖼️ **Ảnh Bìa Profile** — \`50,000 xu\` *(Đổi hình nền \`miprofile\`)*\n\n` +
                `🐾 **4. THÚ CƯNG:**\n` +
                `• *Dùng lệnh \`mipet\` để mở cửa hàng thú cưng và nhận nuôi với giá từ \`2,000,000 xu\`!*`
            )
            .setFooter({ text: 'Chọn nút bên dưới hoặc menu để mua hàng tức thì' })
            .setTimestamp();

        const selectMenu = new StringSelectMenuBuilder()
            .setCustomId('shop_seed_select')
            .setPlaceholder('🌱 Chọn loại Hạt Giống muốn mua...')
            .addOptions(
                new StringSelectMenuOptionBuilder().setLabel('Hạt Lúa Mì (500 xu)').setValue('buy_seed_lua_mi').setEmoji('🌾').setDescription('Thu hoạch: 2,000 xu | Lớn nhanh 3p/lần'),
                new StringSelectMenuOptionBuilder().setLabel('Hạt Cà Chua (2,000 xu)').setValue('buy_seed_ca_chua').setEmoji('🍅').setDescription('Thu hoạch: 8,000 xu | Tưới 10p/lần'),
                new StringSelectMenuOptionBuilder().setLabel('Hạt Bắp Ngô (5,000 xu)').setValue('buy_seed_bap').setEmoji('🌽').setDescription('Thu hoạch: 20,000 xu | Tưới 20p/lần'),
                new StringSelectMenuOptionBuilder().setLabel('Hạt Dâu Tây (15,000 xu)').setValue('buy_seed_dau_tay').setEmoji('🍓').setDescription('Thu hoạch: 65,000 xu | Tưới 45p/lần'),
                new StringSelectMenuOptionBuilder().setLabel('Hạt Dưa Hấu (40,000 xu)').setValue('buy_seed_dua_hau').setEmoji('🍉').setDescription('Thu hoạch: 180,000 xu | Tưới 90p/lần'),
                new StringSelectMenuOptionBuilder().setLabel('Cây Tiền Vàng (100,000 xu)').setValue('buy_seed_cay_vang').setEmoji('🌟').setDescription('Thu hoạch: 450,000 xu | Cực thịnh 3h/lần')
            );

        const rowMenu = new ActionRowBuilder().addComponents(selectMenu);

        const rowButtons1 = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('shop_buy_plot').setLabel(`🚜 Mua Thêm Đất (${nextPlot <= MAX_FARM_PLOTS ? nextPlotPrice.toLocaleString() + ' xu' : 'Đã Đạt Max'})`).setStyle(ButtonStyle.Success).setDisabled(nextPlot > MAX_FARM_PLOTS),
            new ButtonBuilder().setCustomId('buy_ring').setLabel('💍 Mua Nhẫn Cưới').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('buy_bg').setLabel('🖼️ Nền Profile').setStyle(ButtonStyle.Secondary)
        );
        const rowButtons2 = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('buy_fishing_rod').setLabel('🎣 Mua Cần Câu (50k)').setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId('buy_cuoc').setLabel('⛏️ Mua Cuốc (50k)').setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId('farm_open_btn').setLabel('🧑‍🌾 Vào Nông Trại').setStyle(ButtonStyle.Success)
        );

        return message.reply({ embeds: [shopEmbed], components: [rowMenu, rowButtons1, rowButtons2] });
    }

    if (command === 'mikethon') {
        const userData = getUserData(userId);
        if (userData.spouseId) return message.reply('❌ Bạn đã kết hôn rồi! Hãy ly hôn trước nếu muốn đi bước nữa.');
        if (!userData.inventory || !userData.inventory.nhan_cuoi) return message.reply('❌ Bạn cần có **💍 Nhẫn Cưới** để cầu hôn! Hãy mua trong cửa hàng (`mishop`).');
        
        const target = message.mentions.users.first();
        if (!target) return message.reply('❌ Vui lòng tag người bạn muốn cầu hôn. Ví dụ: `mikethon @user`');
        if (target.bot) return message.reply('❌ Bạn không thể kết hôn với Bot!');
        if (target.id === userId) return message.reply('❌ Bạn không thể tự kết hôn với chính mình!');
        
        const targetData = getUserData(target.id);
        if (targetData.spouseId) return message.reply(`❌ **${target.username}** đã kết hôn với người khác rồi!`);

        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`marry_accept_${userId}`).setLabel('Đồng Ý').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(`marry_decline_${userId}`).setLabel('Từ Chối').setStyle(ButtonStyle.Danger)
        );

        const proposeMsg = await message.reply({ content: `💍 <@${target.id}>, bạn có đồng ý kết hôn với **${message.author.username}** không? (Bạn có 60 giây để quyết định)`, components: [row], allowedMentions: { parse: [], users: [target.id], repliedUser: false } });

        const filter = i => i.user.id === target.id && i.customId.startsWith('marry_');
        try {
            const collected = await proposeMsg.awaitMessageComponent({ filter, time: 60000 });
            if (collected.customId.includes('accept')) {
                userData.spouseId = target.id;
                userData.marriageDate = Date.now();
                userData.inventory.nhan_cuoi = 0; // Clear all hoarded rings
                targetData.spouseId = userId;
                targetData.marriageDate = Date.now();
                saveEconomy();
                await collected.update({ content: `🎉 Chúc mừng! **${message.author.username}** và **${target.username}** đã chính thức trở thành vợ chồng!`, components: [] });
            } else {
                await collected.update({ content: `💔 **${target.username}** đã từ chối lời cầu hôn của bạn...`, components: [] });
            }
        } catch (e) {
            await proposeMsg.edit({ content: '⏳ Thời gian cầu hôn đã hết, đối phương không đưa ra câu trả lời.', components: [] });
        }
        return;
    }

    if (command === 'milyhon' || command === 'lyhon') {
        const userData = getUserData(userId);
        if (!userData.spouseId) return message.reply('❌ Bạn chưa kết hôn mà!');
        
        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('divorce_confirm').setLabel('Xác nhận Ly Hôn').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId('divorce_cancel').setLabel('Hủy').setStyle(ButtonStyle.Secondary)
        );
        const divorceMsg = await message.reply({ content: '💔 Bạn có chắc chắn muốn ly hôn không?', components: [row] });
        
        const filter = i => i.user.id === userId && i.customId.startsWith('divorce_');
        try {
            const collected = await divorceMsg.awaitMessageComponent({ filter, time: 60000 });
            if (collected.customId === 'divorce_confirm') {
                const targetId = userData.spouseId;
                const targetData = getUserData(targetId);
                userData.spouseId = null;
                userData.marriageDate = null;
                if (targetData) {
                    targetData.spouseId = null;
                    targetData.marriageDate = null;
                }
                saveEconomy();
                await collected.update({ content: '💔 Bạn đã ly hôn thành công. Cả hai giờ đã là người dưng.', components: [] });
            } else {
                await collected.update({ content: '✅ Đã hủy thao tác ly hôn.', components: [] });
            }
        } catch (e) {
            await divorceMsg.edit({ content: '⏳ Đã hết thời gian xác nhận.', components: [] });
        }
        return;
    }

// ==========================================
// 🌄 HỆ THỐNG LƯU TRỮ VÀ XỬ LÝ ẢNH NỀN PROFILE (VĨNH VIỄN & CHỐNG HẾT HẠN)
// ==========================================
const BG_DIR = path.join(__dirname, 'data', 'backgrounds');
if (!fs.existsSync(BG_DIR)) {
    try { fs.mkdirSync(BG_DIR, { recursive: true }); } catch {}
}

function getUserBackgroundPath(uId) {
    if (!fs.existsSync(BG_DIR)) return null;
    for (const ext of ['png', 'jpg', 'jpeg', 'gif', 'webp']) {
        const p = path.join(BG_DIR, `${uId}.${ext}`);
        if (fs.existsSync(p)) return { filePath: p, ext };
    }
    return null;
}

async function saveUserBackground(uId, url) {
    try {
        if (!fs.existsSync(BG_DIR)) fs.mkdirSync(BG_DIR, { recursive: true });
        if (!/^\d{17,20}$/.test(String(uId))) throw new Error('ID người dùng không hợp lệ.');
        const { buffer, format: ext } = await downloadPublicImage(url, { maxBytes: 8 * 1024 * 1024, timeoutMs: 15000 });
        if (buffer.length < 100) throw new Error('File ảnh rỗng hoặc không tải được.');
        const savePath = path.join(BG_DIR, `${uId}.${ext}`);
        fs.writeFileSync(savePath + '.tmp', buffer);
        fs.renameSync(savePath + '.tmp', savePath);

        // Xoá các định dạng cũ của user nếu có
        ['png', 'jpg', 'jpeg', 'gif', 'webp'].forEach(e => {
            const oldP = path.join(BG_DIR, `${uId}.${e}`);
            if (e !== ext && fs.existsSync(oldP)) {
                try { fs.unlinkSync(oldP); } catch {}
            }
        });
        return { success: true, filePath: savePath, ext };
    } catch (err) {
        return { success: false, error: err.message || 'Lỗi không xác định khi tải ảnh' };
    }
}

    // 2. Lệnh xem hồ sơ: miprofile hoặc mip
    if (command === 'miprofile' || command === 'mip') {
        const userData = getUserData(userId);
        const xpNeeded = xpNeededForLevel(userData.level);
        const userAvatar = message.author.displayAvatarURL({ extension: 'png', size: 256 });
        
        const btnSell = new ButtonBuilder().setCustomId('profile_sell_item').setLabel('Bán Đồ').setStyle(ButtonStyle.Danger);
            try { btnSell.setEmoji(PROFILE_EMOJI.coin); } catch {}
            const btnShop = new ButtonBuilder().setCustomId('profile_shop').setLabel('Mua Sắm').setStyle(ButtonStyle.Primary);
            try { btnShop.setEmoji(PROFILE_EMOJI.diamond); } catch {}

        const row = new ActionRowBuilder().addComponents(btnSell, btnShop);

        // Kiểm tra ảnh nền Profile
        let bgAttachment = null;
        let bgInfo = getUserBackgroundPath(userId);

        // Nếu chưa lưu local nhưng user có URL cũ trong userData.bgUrl -> thử tải và cache về máy
        if (!bgInfo && userData.bgUrl && userData.bgUrl.startsWith('http')) {
            const cached = await saveUserBackground(userId, userData.bgUrl);
            if (cached.success) {
                bgInfo = { filePath: cached.filePath, ext: cached.ext };
                userData.bgUrl = 'local';
                saveEconomy();
            } else {
                // Link cũ đã chết / hết hạn -> xoá để không bao giờ hiện khung ảnh vỡ nữa
                userData.bgUrl = null;
                saveEconomy();
            }
        }

        if (bgInfo) {
            const fileName = `profile_bg_${userId}.${bgInfo.ext}`;
            bgAttachment = new AttachmentBuilder(bgInfo.filePath, { name: fileName });
        }
        const replyPayload = buildProfilePayload({
            user: message.author, data: userData, xpNeeded, avatarUrl: userAvatar,
            backgroundAttachment: bgAttachment, backgroundUnavailable: !bgInfo && !!userData.bgUrl, rows: [row]
        });

        return message.reply(replyPayload);
    }

    // ==========================================
    // 🎒 HỆ THỐNG KHO ĐỒ & BÁN ĐỒ TÁCH PHẨM CẤP
    // ==========================================
    if (command === 'mikho' || command === 'mibando' || command === 'miban' || command === 'mibanca') {
        const userData = getUserData(userId);
        const inv = userData.inventory || {};
        const farm = getFarmData(userId);
        
        const argsList = message.content.trim().split(/\s+/);
        const isDirectSell = (command === 'mibando' || command === 'miban' || command === 'mibanca');
        const isMikhoSell = (command === 'mikho' && (argsList[1] === 'sell' || argsList[1] === 'bán' || argsList[1] === 'ban'));

        if (isDirectSell || isMikhoSell) {
            const sellBanInfo = isMinigameBanned(userId);
            if (sellBanInfo) return message.reply({ content: '🚫 Bạn đang bị cấm minigame, không thể bán đồ!', allowedMentions: { repliedUser: false } });
            const tierArg = (command === 'mibanca') ? 'ca' : (isDirectSell ? (argsList[1] || 'all') : (argsList[2] || 'all'));
            const result = sellArtifactsHelper(message.author, userId, tierArg, message.guild?.id);
            return message.reply({ content: result.message, allowedMentions: { repliedUser: false } });
        }

        const embed = new EmbedBuilder()
            .setColor('#F1C40F')
            .setTitle(`🎒 KHO ĐỒ CỦA ${message.author.username.toUpperCase()}`)
            .setDescription(`💰 **Số dư ví:** \`${userData.balance.toLocaleString()} xu\``)
            .setThumbnail(message.author.displayAvatarURL())
            .setTimestamp();

        let docoCount = 0;
        let docoStr = '';
        if (inv.do_co_4) { docoStr += `• 🌟 **Đồ Cổ (Truyền Thuyết):** \`${inv.do_co_4}\` món *(~200k-500k/món)*\n`; docoCount += inv.do_co_4; }
        if (inv.do_co_3) { docoStr += `• 💜 **Đồ Cổ (Sử Thi):** \`${inv.do_co_3}\` món *(~50k-100k/món)*\n`; docoCount += inv.do_co_3; }
        if (inv.do_co_2) { docoStr += `• 💙 **Đồ Cổ (Hiếm):** \`${inv.do_co_2}\` món *(~15k-35k/món)*\n`; docoCount += inv.do_co_2; }
        if (inv.do_co) { docoStr += `• 💚 **Đồ Cổ (Thường):** \`${inv.do_co}\` món *(~3k-8k/món)*\n`; docoCount += inv.do_co; }
        if (inv.ve_chai) { docoStr += `• 📦 **Ve chai / Đồ cũ:** \`${inv.ve_chai}\` món *(~1k-3k/món)*\n`; docoCount += inv.ve_chai; }
        
        let fishCount = 0;
        let fishStr = '';
        if (inv.ca_truyenthuyet) { fishStr += `• 🧜‍♀️ **Tiên Cá (Truyền Thuyết):** \`${inv.ca_truyenthuyet}\` con\n`; fishCount += inv.ca_truyenthuyet; }
        if (inv.ca_thanthoai) { fishStr += `• 🐬 **Cá Heo Hồng (Thần Thoại):** \`${inv.ca_thanthoai}\` con\n`; fishCount += inv.ca_thanthoai; }
        if (inv.ca_cuchiem) { fishStr += `• 🦈 **Cá Mập Con (Cực Hiếm):** \`${inv.ca_cuchiem}\` con\n`; fishCount += inv.ca_cuchiem; }
        if (inv.ca_hiem) { fishStr += `• 🐡 **Cá Ngừ (Hiếm):** \`${inv.ca_hiem}\` con\n`; fishCount += inv.ca_hiem; }
        if (inv.ca_kha) { fishStr += `• 🐠 **Cá Hồi (Khá):** \`${inv.ca_kha}\` con\n`; fishCount += inv.ca_kha; }
        if (inv.ca_thuong) { fishStr += `• 🐟 **Cá Thường/Rô Phi:** \`${inv.ca_thuong}\` con\n`; fishCount += inv.ca_thuong; }

        embed.addFields({
            name: `🏺 Đồ Cổ & Ve Chai (${docoCount} món)`,
            value: docoStr || '*Chưa có món nào! Dùng `mitimdo` để đi săn đồ cổ.*',
            inline: false
        });

        embed.addFields({
            name: `🎣 Cá Câu Được (${fishCount} con)`,
            value: fishStr || '*Chưa có con cá nào! Dùng `micaoca` để câu cá.*',
            inline: false
        });

        let mineralCount = 0;
        let mineralStr = '';
        if (inv.kim_cuong) { mineralStr += `• 💎 **Kim Cương Thô:** \`${inv.kim_cuong}\` viên *(~25k-50k/viên)*\n`; mineralCount += inv.kim_cuong; }
        if (inv.hong_ngoc) { mineralStr += `• 🔴 **Hồng Ngọc Cổ:** \`${inv.hong_ngoc}\` viên *(~15k-30k/viên)*\n`; mineralCount += inv.hong_ngoc; }
        if (inv.quang_vang) { mineralStr += `• 🪙 **Quặng Vàng:** \`${inv.quang_vang}\` khối *(~8k-18k/khối)*\n`; mineralCount += inv.quang_vang; }
        if (inv.quang_sat) { mineralStr += `• 🪨 **Quặng Sắt:** \`${inv.quang_sat}\` khối *(~3k-7k/khối)*\n`; mineralCount += inv.quang_sat; }
        if (inv.da_cuoi) { mineralStr += `• 🪨 **Đá Cuội/Thạch Anh:** \`${inv.da_cuoi}\` cục *(~1k-2.5k/cục)*\n`; mineralCount += inv.da_cuoi; }

        embed.addFields({
            name: `⛏️ Khoáng Sản & Kim Cương (${mineralCount} món)`,
            value: mineralStr || '*Chưa có khoáng sản nào! Dùng `midao` để đi khai thác.*',
            inline: false
        });

        let specialStr = '';
        if (inv.nhan_cuoi) specialStr += `• 💍 **Nhẫn Cưới:** \`${inv.nhan_cuoi}\` chiếc\n`;
        if (inv.bg_profile) specialStr += `• 🖼️ **Quyền Đổi Ảnh Bìa Profile** *(Đã kích hoạt)*\n`;
        if (userData.bgUrl) specialStr += `• 🌄 **Hình nền Profile hiện tại:** [Xem ảnh](${userData.bgUrl})\n`;
        embed.addFields({
            name: '✨ Vật Phẩm Đặc Biệt',
            value: specialStr || '*Không có vật phẩm đặc biệt.*',
            inline: false
        });

        // Thêm thông tin nông sản trong kho
        let seedsStr = [];
        let harvestStr = [];
        for (const cropId in farm.inventory?.seeds || {}) {
            const c = farm.inventory.seeds[cropId];
            if (c > 0 && FARM_CROPS[cropId]) seedsStr.push(`${FARM_CROPS[cropId].emoji} ${FARM_CROPS[cropId].name}: \`${c}\` hạt`);
        }
        for (const cropId in farm.inventory?.harvest || {}) {
            const c = farm.inventory.harvest[cropId];
            if (c > 0 && FARM_CROPS[cropId]) harvestStr.push(`${FARM_CROPS[cropId].emoji} ${FARM_CROPS[cropId].name}: \`${c}\` củ/quả`);
        }
        embed.addFields({
            name: '🌾 Nông Sản & Hạt Giống',
            value: `🌱 **Hạt giống:** ${seedsStr.join(', ') || '*Không có*'}\n🧺 **Nông sản:** ${harvestStr.join(', ') || '*Không có*'}\n*(Dùng \`mifarm\` hoặc \`mibns\` để quản lý)*`,
            inline: false
        });

        embed.setFooter({ text: 'Bấm nút bên dưới hoặc gõ "mikho ban [thuong/hiem/suthi/truyenthuyet/all]"' });

        const row1 = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId("mikho_sell:thuong").setLabel("📦 Bán Thường").setStyle(ButtonStyle.Success).setDisabled((inv.do_co || 0) + (inv.ve_chai || 0) + (inv.ca_thuong || 0) === 0),
            new ButtonBuilder().setCustomId("mikho_sell:hiem").setLabel("💙 Bán Khá/Hiếm").setStyle(ButtonStyle.Primary).setDisabled((inv.do_co_2 || 0) + (inv.ca_kha || 0) + (inv.ca_hiem || 0) === 0),
            new ButtonBuilder().setCustomId("mikho_sell:suthi").setLabel("💜 Bán Sử Thi/CH").setStyle(ButtonStyle.Primary).setDisabled((inv.do_co_3 || 0) + (inv.ca_cuchiem || 0) === 0),
            new ButtonBuilder().setCustomId("mikho_sell:truyenthuyet").setLabel("🌟 Bán TT/Thần Thoại").setStyle(ButtonStyle.Secondary).setDisabled((inv.do_co_4 || 0) + (inv.ca_thanthoai || 0) + (inv.ca_truyenthuyet || 0) === 0)
        );
        const row2 = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId("mikho_sell:ca").setLabel("🎣 Bán Tất Cả Cá").setStyle(ButtonStyle.Primary).setDisabled(fishCount === 0),
            new ButtonBuilder().setCustomId("mikho_sell:doco").setLabel("🏺 Bán Tất Cả Đồ Cổ").setStyle(ButtonStyle.Primary).setDisabled(docoCount === 0),
            new ButtonBuilder().setCustomId("mikho_sell:all").setLabel("💰 Bán Tất Cả").setStyle(ButtonStyle.Danger).setDisabled(docoCount + fishCount === 0)
        );

        return message.reply({ embeds: [embed], components: [row1, row2] });
    }

    if (command === 'mibg' || command === 'setbackground') {
        const userData = getUserData(userId);
        if (!userData.inventory || !userData.inventory.bg_profile) {
            return message.reply('❌ Bạn chưa mua **Ảnh Bìa Profile** trong Cửa Hàng (`mishop`)!');
        }
        
        if (args[1] === 'clear' || args[1] === 'xoa') {
            ['png', 'jpg', 'jpeg', 'gif', 'webp'].forEach(e => {
                const oldP = path.join(BG_DIR, `${userId}.${e}`);
                if (fs.existsSync(oldP)) { try { fs.unlinkSync(oldP); } catch {} }
            });
            userData.bgUrl = null;
            saveEconomy();
            return message.reply('✅ Đã xóa Ảnh Bìa Profile! Ảnh bìa của bạn đã trở về mặc định.');
        }

        const attachment = message.attachments.find(a => 
            a.contentType?.startsWith('image/') || 
            /\.(jpeg|jpg|gif|png|webp)(\?.*)?$/i.test(a.name || a.url)
        );
        const targetUrl = attachment ? attachment.url : args[1];

        if (!targetUrl || !targetUrl.startsWith('http')) {
            return message.reply('❌ Vui lòng đính kèm file ảnh hoặc cung cấp link ảnh trực tiếp hợp lệ (đuôi .png, .jpg, .gif, .webp)!\n💡 **Cách dùng:**\n• Gửi ảnh từ máy tính/điện thoại kèm chữ `mibg`\n• Hoặc gõ: `mibg <link_ảnh>`\n• Gõ `mibg clear` để xóa nền.');
        }

        const waitMsg = await message.reply('⏳ Đang tải và lưu trữ ảnh nền của bạn lên máy chủ Mimi...').catch(() => null);
        const saveRes = await saveUserBackground(userId, targetUrl);

        if (!saveRes.success) {
            const errReply = `❌ Không thể lưu ảnh nền này: **${saveRes.error}**\n💡 Vui lòng thử lại bằng cách gửi trực tiếp file ảnh từ máy của bạn kèm chữ \`mibg\`.`;
            if (waitMsg) return waitMsg.edit(errReply);
            return message.reply(errReply);
        }

        userData.bgUrl = 'local';
        saveEconomy();

        const previewAttachment = new AttachmentBuilder(saveRes.filePath, { name: `preview_${userId}.${saveRes.ext}` });
        const successText = '✅ Đã lưu trữ và cài đặt **Ảnh Bìa Profile** thành công! Hình ảnh đã được lưu vĩnh viễn trên máy chủ Mimi Bot.\nDùng lệnh `miprofile` để xem thẻ hồ sơ của bạn!';
        if (waitMsg) {
            await waitMsg.delete().catch(() => null);
        }
        return message.reply({ content: successText, files: [previewAttachment] });
    }
    
    // ==========================================
    // 🔍 LỆNH TÌM ĐỒ CỔ & TÌM NHANH: mitimdo | mitimnhanh | mitn
    // ==========================================
    if (command === 'mitimdo' || command === 'mitd' || command === 'mitim' || command === 'mitimnhanh' || command === 'mitn' || command === 'mitimdonhanh' || command === 'mifastsearch') {
        const isFastCommand = command === 'mitimnhanh' || command === 'mitn' || command === 'mitimdonhanh' || command === 'mifastsearch';
        let count = 1;
        let isFast = isFastCommand;
        if (isFastCommand) {
            count = 10;
            if (args[1]) {
                const parsed = parseInt(args[1], 10);
                if (!isNaN(parsed) && parsed > 0) count = Math.min(parsed, 30);
            }
        } else if (args[1]) {
            const parsed = parseInt(args[1], 10);
            if (!isNaN(parsed) && parsed > 1) {
                count = Math.min(parsed, 30);
                isFast = true;
            }
        }

        const res = executeSearching(userId, message.author.username, message.author.displayAvatarURL(), count, isFast, message.guild?.id);
        if (!res.ok) {
            return message.reply({ content: res.message, allowedMentions: { repliedUser: false } });
        }
        return message.reply({ embeds: [res.embed] });
    }

    // ==========================================
    // 🎣 LỆNH CÂU CÁ & CÂU NHANH: micaoca | mifish | micaonhanh | micn
    // ==========================================
    if (command === 'micaoca' || command === 'mifish' || command === 'micaonhanh' || command === 'micn' || command === 'mifastfish' || command === 'mifishfast') {
        const isFastCommand = command === 'micaonhanh' || command === 'micn' || command === 'mifastfish' || command === 'mifishfast';
        let count = 1;
        if (isFastCommand) {
            count = 10;
            if (args[1]) {
                const parsed = parseInt(args[1], 10);
                if (!isNaN(parsed) && parsed > 0) count = Math.min(parsed, 30);
            }
        } else if (args[1]) {
            const parsed = parseInt(args[1], 10);
            if (!isNaN(parsed) && parsed > 1) {
                count = Math.min(parsed, 30);
            }
        }

        const res = executeFishing(userId, message.author.username, message.author.displayAvatarURL(), count);
        if (!res.ok) {
            return message.reply({ content: res.message, allowedMentions: { repliedUser: false } });
        }
        return message.reply({ embeds: [res.embed] });
    }

// ==========================================
// 🐾 HỆ THỐNG QUẢN LÝ & CẬP NHẬT TRẠNG THÁI THÚ CƯNG (PET SYSTEM V2)
// ==========================================
    // 🐾 LỆNH NUÔI THÚ: mipet | minuoithu
    if (command === 'mipet' || command === 'minuoithu') {
        const userData = getUserData(userId);
        if (!userData.pet) {
            const adoptEmbed = new EmbedBuilder()
                .setColor('#E67E22')
                .setTitle('🐾 SHOP THÚ CƯNG')
                .setDescription('Bạn chưa có thú cưng nào! Hãy chọn mua một bé thú cưng để làm bạn và nhận nhiều may mắn nhé:\n\n' +
                                '🐶 **Chó Cún** — `2,000,000 xu` *(Trung thành, nhanh nhẹn)*\n' +
                                '🐱 **Mèo Miu** — `2,000,000 xu` *(Đáng yêu, may mắn)*\n' +
                                '🦜 **Vẹt** — `2,000,000 xu` *(Thông minh, vui nhộn)*\n' +
                                '🐰 **Thỏ Trắng** — `2,000,000 xu` *(Hiền lành, nhanh nhẹn)*')
                .setThumbnail(message.author.displayAvatarURL());
            
            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('pet_adopt_dog').setLabel('🐶 Nhận Nuôi Chó').setStyle(ButtonStyle.Primary),
                new ButtonBuilder().setCustomId('pet_adopt_cat').setLabel('🐱 Nhận Nuôi Mèo').setStyle(ButtonStyle.Primary),
                new ButtonBuilder().setCustomId('pet_adopt_parrot').setLabel('🦜 Nhận Nuôi Vẹt').setStyle(ButtonStyle.Primary),
                new ButtonBuilder().setCustomId('pet_adopt_rabbit').setLabel('🐰 Nhận Nuôi Thỏ').setStyle(ButtonStyle.Primary)
            );
            return message.reply({ embeds: [adoptEmbed], components: [row] });
        }

        const pet = userData.pet;
        if (rememberPetAlertTarget(pet, message)) saveEconomy();
        const changed = applyPetDecayRealtime(pet);
        if (changed) saveEconomy();

        const petEmbed = buildPetEmbed(message.author, pet);
        const components = buildPetComponents(userId, pet, userData);

        const petMessage = await message.reply({ embeds: [petEmbed], components: components });
        petPanels.watch(petMessage, message.author);
        return petMessage;
    }

    // 3. Lệnh tung đồng xu: micf | micoinflip | giới hạn 250,000 xu / lần, hỗ trợ 'all'
    if (command === 'micf' || command === 'micoinflip') {
        const banInfo = isMinigameBanned(userId);
        if (banInfo) {
            return message.reply({ 
                content: `🚫 **BẠN ĐÃ BỊ CẤM CHƠI MINIGAME!**\n📝 **Lý do:** ${banInfo.reason || 'Vi phạm quy định'}\n⏱️ **Thời điểm cấm:** <t:${Math.floor(banInfo.bannedAt / 1000)}:f>\n👑 *Vui lòng liên hệ Owner bot nếu có thắc mắc.*`,
                allowedMentions: { repliedUser: false } 
            });
        }

        const MAX_BET = 250_000;
        const userData = getUserData(userId);

        let rawBet = args[1] ? args[1].toLowerCase() : null;
        let sideInput = args[2] ? args[2].toLowerCase() : null;

        if (!rawBet) {
            return message.reply({ 
                content: `❌ Cú pháp sai! Vd: \`${command} 50000 ngua\` hoặc \`${command} all sap\`\n⚠️ Cược tối đa **${MAX_BET.toLocaleString()} xu/lần**.`, 
                allowedMentions: { repliedUser: false } 
            });
        }

        // 'all' → cược tối đa (250k hoặc toàn bộ xu nếu ít hơn)
        let bet;
        if (rawBet === 'all') {
            bet = Math.min(userData.balance, MAX_BET);
        } else {
            // Chỉ nhận chuỗi thuần số: parseInt('100k') = 100 nên phải chặn đuôi rác
            if (!/^\d+$/.test(rawBet.trim())) {
                return message.reply({ content: `❌ Số tiền cược không hợp lệ! Chỉ nhập số, ví dụ \`100000\` hoặc \`all\`.`, allowedMentions: { repliedUser: false } });
            }
            bet = parseInt(rawBet, 10);
            if (isNaN(bet) || bet <= 0) {
                return message.reply({ content: `❌ Số tiền cược không hợp lệ!`, allowedMentions: { repliedUser: false } });
            }
            if (bet > MAX_BET) {
                return message.reply({ content: `❌ Cược tối đa mỗi lần là **${MAX_BET.toLocaleString()} xu**!`, allowedMentions: { repliedUser: false } });
            }
        }

        if (bet <= 0) {
            return message.reply({ content: `❌ Bạn không có xu để đặt cược!`, allowedMentions: { repliedUser: false } });
        }

        if (sideInput === 'ngửa') sideInput = 'ngua';
        if (sideInput === 'sấp') sideInput = 'sap';
        if (sideInput !== 'ngua' && sideInput !== 'sap') {
            return message.reply({ content: '❌ Bạn phải chọn `ngua` (Ngửa) hoặc `sap` (Sấp)!', allowedMentions: { repliedUser: false } });
        }

        if (userData.balance < bet) {
            return message.reply({ content: `❌ Bạn không đủ xu (Số dư: **${userData.balance.toLocaleString()} xu**)`, allowedMentions: { repliedUser: false } });
        }

        const result = Math.random() < 0.5 ? 'ngua' : 'sap';
        const resultText = result === 'ngua' ? 'Ngửa 🪙' : 'Sấp 🪙';

        if (sideInput === result) {
            const winAmount = bet;
            userData.balance += winAmount;
            recordEconomyIncome(userId, message.guild?.id, winAmount, 'coinflip_win');
            addTransaction(userId, 'in', winAmount, 'Thắng tung đồng xu');
            saveEconomy();
            return message.reply({ content: `🪙 Kết quả: **${resultText}**\n🎉 Đúng rồi! Bạn thắng **+${winAmount.toLocaleString()} xu**! Số dư: **${userData.balance.toLocaleString()} xu**`, allowedMentions: { repliedUser: false } });
        } else {
            userData.balance -= bet;
            saveEconomy();
            return message.reply({ content: `🪙 Kết quả: **${resultText}**\n💸 Sai rồi! Mất **-${bet.toLocaleString()} xu**. Số dư: **${userData.balance.toLocaleString()} xu**`, allowedMentions: { repliedUser: false } });
        }
    }
    // 4. Lệnh chuyển xu cho người khác: migive @user [số_tiền]
    if (command === 'migive' || command === 'mig') {
        const targetMember = message.mentions.members.first();
        const rawAmount = args[2] ? String(args[2]).trim() : '';
        const amount = /^\d+$/.test(rawAmount) ? parseInt(rawAmount, 10) : NaN;

        if (!targetMember || !amount || isNaN(amount) || amount <= 0) {
            return message.reply({ 
                content: `❌ Cú pháp sai! Vui lòng gõ:\n\`migive @người_nhận [số_tiền]\`\nVí dụ: \`migive @Username 500\``, 
                allowedMentions: { repliedUser: false } 
            });
        }

        if (targetMember.id === userId) {
            return message.reply({ content: '❌ Bạn không thể chuyển xu cho chính mình!', allowedMentions: { repliedUser: false } });
        }

        const senderData = getUserData(userId);
        if (senderData.balance < amount) {
            return message.reply({ content: `❌ Bạn không đủ xu để thực hiện giao dịch này (Số dư: ${senderData.balance.toLocaleString()} xu)!`, allowedMentions: { repliedUser: false } });
        }

        if (amount > 5000000) {
            const banResult = applyMinigameBan(
                userId,
                `Chuyển quá giới hạn 5,000,000 xu một lần`,
                null, // Theo cấp bậc: Lần n = n ngày, 10 lần = vĩnh viễn
                client.user,
                message.guild?.name,
                message.guild?.id
            );
            
            const timeNotice = banResult.isPermanent ? '❌ **VĨNH VIỄN** (Do vi phạm 10 lần trong tháng)' : `**${banResult.banCount} ngày** (Cấp độ phạt: Lần ${banResult.banCount}/10)`;
            return message.reply({ content: `🚨 **CẢNH BÁO:** Bạn đã bị cấm minigame/kinh tế ${timeNotice} do vi phạm giới hạn chuyển xu!`, allowedMentions: { repliedUser: false } });
        }

        const receiverData = getUserData(targetMember.id);
        const todayStr = new Date(Date.now() + 7 * 3600 * 1000).toISOString().split('T')[0];
        
        if (receiverData.lastGiveReceivedDate !== todayStr) {
            receiverData.dailyReceived = 0;
            receiverData.lastGiveReceivedDate = todayStr;
        }
        
        const limitPerDay = (receiverData.level || 1) * 500000;
        if (receiverData.dailyReceived + amount > limitPerDay) {
            return message.reply({ content: `❌ Giao dịch thất bại! **${targetMember.user.username}** (Level ${receiverData.level || 1}) chỉ có thể nhận tối đa ${limitPerDay.toLocaleString()} xu/ngày. Hôm nay họ đã nhận ${receiverData.dailyReceived.toLocaleString()} xu.`, allowedMentions: { repliedUser: false } });
        }

        senderData.balance -= amount;
        receiverData.balance += amount;
        receiverData.dailyReceived += amount;
        recordEconomyIncome(targetMember.id, message.guild?.id, amount, 'migive_nhan');
        
        addTransaction(userId, 'out', amount, `Chuyển cho ${targetMember.user.username} (${targetMember.id})`);
        addTransaction(targetMember.id, 'in', amount, `Nhận từ ${message.author.username} (${userId})`);
        
        const senderAgeDays = (Date.now() - message.author.createdAt.getTime()) / (1000 * 60 * 60 * 24);
        if (senderAgeDays < 30 && amount >= 50000) {
            const adminChannel = client.channels.cache.get('1549668765137117205');
            if (adminChannel && adminChannel.isTextBased?.()) {
                const warnEmbed = new EmbedBuilder()
                    .setTitle('🚨 BÁO ĐỘNG NGHI VẤN CLONE (RỬA TIỀN)')
                    .setColor('#FF0000')
                    .setDescription(`Phát hiện tài khoản mới tạo chuyển xu!`)
                    .addFields(
                        { name: 'Kẻ gửi (Nghi vấn clone)', value: `<@${userId}> (\`${userId}\`)\nTên: ${message.author.username}\nTuổi TK: ${Math.floor(senderAgeDays)} ngày\nNgày tạo: <t:${Math.floor(message.author.createdAt.getTime()/1000)}:d>` },
                        { name: 'Người nhận', value: `<@${targetMember.id}> (\`${targetMember.id}\`)\nTên: ${targetMember.user.username}` },
                        { name: 'Số tiền chuyển', value: `**${amount.toLocaleString()} xu**` },
                        { name: 'Lệnh quản lý', value: `Dùng lệnh \`/checkclone\` để kiểm tra chi tiết giao dịch hoặc \`/banminigame\` nếu vi phạm.` }
                    )
                    .setTimestamp();
                adminChannel.send({ embeds: [warnEmbed] }).catch(() => null);
            }
        }
        
        saveEconomy();

        return message.reply({ 
            content: `✅ **Giao dịch thành công!**\n💸 Bạn đã chuyển **${amount.toLocaleString()} xu** cho **${targetMember.user.username}**.`, 
            allowedMentions: { repliedUser: false } 
        });
    }
    // 5. Lệnh xem số dư: micash hoặc mic
    if (command === 'micash' || command === 'mic' || command === `${gConfig.prefix}cash` || command === `${gConfig.prefix}c`) {
        const userData = getUserData(userId);
        return message.reply({ content: `💰 **Ví tiền của bạn:** \`${userData.balance.toLocaleString()} xu\``, allowedMentions: { repliedUser: false } });
    }

    // 5b. Lệnh top xu: mitop / mit — xem bảng xếp hạng người nhiều xu nhất
    // 5b. Lệnh top xu: mitop / mit — xem bảng xếp hạng người nhiều xu nhất
    if (command === 'mitop' || command === 'mit') {
        const sorted = Object.values(economyData)
            .filter(u => u.balance > 0)
            .sort((a, b) => b.balance - a.balance)
            .slice(0, 10);

        if (!sorted.length) return message.reply({ content: 'ℹ️ Chưa có dữ liệu xu nào.', allowedMentions: { repliedUser: false } });

        const medals = ['🥇', '🥈', '🥉'];
        const lines = [];
        
        for (let i = 0; i < sorted.length; i++) {
            const u = sorted[i];
            let nameTag = `<@${u.userId}>`;
            
            // Nếu không có trong cache, fetch từ API Discord để lấy username
            try {
                let userObj = client.users.cache.get(u.userId);
                if (!userObj) {
                    userObj = await client.users.fetch(u.userId);
                }
                if (userObj) {
                    nameTag = `**${userObj.username}**`;
                }
            } catch (e) {
                // Không tìm thấy user
            }
            
            lines.push(`${medals[i] || `**${i + 1}.**`} ${nameTag} — \`${u.balance.toLocaleString()} xu\``);
        }

        const embed = new EmbedBuilder()
            .setColor('#F1C40F')
            .setTitle('🏆 BẢNG XẾP HẠNG XU TOÀN HỆ THỐNG')
            .setDescription(lines.join('\n'))
            .setFooter({ text: 'Top 10 người nhiều xu nhất' })
            .setTimestamp();

        return message.reply(embedToV2Payload(embed, { allowedMentions: { repliedUser: false } }));
    }

    // ==========================================
    // 🎮 HELPER DÙNG CHUNG: PHÂN TÍCH SỐ CƯỢC
    // Trả về { bet, error } — 'all' = min(số dư, 250,000)
    // ==========================================
    function parseBet(rawArg, balance) {
        const MAX_BET = 250_000;
        if (!rawArg) return { bet: 0, error: `❌ Thiếu số tiền cược!\n• Cú pháp: \`[lệnh] [số_tiền] ...\` hoặc \`[lệnh] all ...\`\n• Cược tối đa: **${MAX_BET.toLocaleString()} xu/lần**` };
        if (rawArg.toLowerCase() === 'all') {
            const bet = Math.min(balance, MAX_BET);
            if (bet <= 0) return { bet: 0, error: '❌ Bạn không có xu để đặt cược!' };
            return { bet, error: null };
        }
        // Chỉ nhận chuỗi thuần số: parseInt('100k') = 100 nên phải chặn đuôi rác
        if (!/^\d+$/.test(rawArg.trim())) return { bet: 0, error: '❌ Số tiền cược không hợp lệ! Chỉ nhập số, ví dụ `100000` hoặc `all`.' };
        const bet = parseInt(rawArg, 10);
        if (isNaN(bet) || bet <= 0) return { bet: 0, error: '❌ Số tiền cược không hợp lệ!' };
        if (bet > MAX_BET) return { bet: 0, error: `❌ Cược tối đa mỗi lần là **${MAX_BET.toLocaleString()} xu**! Dùng \`all\` để cược tối đa.` };
        if (bet > balance) return { bet: 0, error: `❌ Không đủ xu! Số dư: **${balance.toLocaleString()} xu**` };
        return { bet, error: null };
    }

    // 6. Xúc xắc: mid6 | mixucxac — Tung 2 xúc xắc, đặt cao(cao)/thap(thap), tổng lẻ(le)/chẵn(chan)
    if (command === 'mid6' || command === 'mixucxac') {
        const banInfo = isMinigameBanned(userId);
        if (banInfo) {
            return message.reply({ 
                content: `🚫 **BẠN ĐÃ BỊ CẤM CHƠI MINIGAME!**\n📝 **Lý do:** ${banInfo.reason || 'Vi phạm quy định'}\n⏱️ **Thời điểm cấm:** <t:${Math.floor(banInfo.bannedAt / 1000)}:f>\n👑 *Vui lòng liên hệ Owner bot nếu có thắc mắc.*`,
                allowedMentions: { repliedUser: false } 
            });
        }
        const userData = getUserData(userId);
        const { bet, error } = parseBet(args[1], userData.balance);
        if (error) return message.reply({ content: error + `\nCú pháp: \`${command} [số/all] [cao/thap/le/chan]\`\nVí dụ: \`${command} all cao\``, allowedMentions: { repliedUser: false } });

        const choice = args[2] ? args[2].toLowerCase() : null;
        const validChoices = ['cao', 'thap', 'le', 'chan'];
        if (!choice || !validChoices.includes(choice)) {
            return message.reply({ content: `❌ Chọn 1 trong 4 lựa chọn: \`cao\` / \`thap\` / \`le\` / \`chan\`\nCú pháp: \`${command} [số/all] [lựa chọn]\``, allowedMentions: { repliedUser: false } });
        }

        const d1 = Math.floor(Math.random() * 6) + 1;
        const d2 = Math.floor(Math.random() * 6) + 1;
        const total = d1 + d2;
        const diceEmojis = ['', ...Array.from({ length: 6 }, (_, face) => emojiForKey(`dice${face + 1}`) || `[${face + 1}]`)];

        const win = (choice === 'cao' && total >= 7) || (choice === 'thap' && total < 7) ||
                    (choice === 'le' && total % 2 !== 0) || (choice === 'chan' && total % 2 === 0);

        if (win) {
            userData.balance += bet;
            recordEconomyIncome(userId, message.guild?.id, bet, 'xucxac_win');
            addTransaction(userId, 'in', bet, 'Thắng xúc xắc');
            saveEconomy();
            return message.reply({ content: `${diceEmojis[d1]}${diceEmojis[d2]} Tổng: **${total}** — Bạn đặt **${choice}** → **ĐÚNG!** +**${bet.toLocaleString()} xu** 🎉\nSố dư: **${userData.balance.toLocaleString()} xu**`, allowedMentions: { repliedUser: false } });
        } else {
            userData.balance -= bet;
            addTransaction(userId, 'out', bet, 'Thua xúc xắc');
            saveEconomy();
            return message.reply({ content: `${diceEmojis[d1]}${diceEmojis[d2]} Tổng: **${total}** — Bạn đặt **${choice}** → **SAI!** -**${bet.toLocaleString()} xu** 💸\nSố dư: **${userData.balance.toLocaleString()} xu**`, allowedMentions: { repliedUser: false } });
        }
    }

    // 7. Tài Xỉu: mitx | mitaixiu — Tài (4-6) / Xỉu (1-3) với 1 xúc xắc
    if (command === 'mitx' || command === 'mitaixiu') {
        const banInfo = isMinigameBanned(userId);
        if (banInfo) {
            return message.reply({ 
                content: `🚫 **BẠN ĐÃ BỊ CẤM CHƠI MINIGAME!**\n📝 **Lý do:** ${banInfo.reason || 'Vi phạm quy định'}\n⏱️ **Thời điểm cấm:** <t:${Math.floor(banInfo.bannedAt / 1000)}:f>\n👑 *Vui lòng liên hệ Owner bot nếu có thắc mắc.*`,
                allowedMentions: { repliedUser: false } 
            });
        }
        const userData = getUserData(userId);
        const { bet, error } = parseBet(args[1], userData.balance);
        if (error) return message.reply({ content: error + `\nCú pháp: \`${command} [số/all] [tai/xiu]\``, allowedMentions: { repliedUser: false } });

        const choice = args[2] ? args[2].toLowerCase() : null;
        if (choice !== 'tai' && choice !== 'xiu' && choice !== 'tài' && choice !== 'xỉu') {
            return message.reply({ content: `❌ Chọn \`tai\` (Tài: 4-6) hoặc \`xiu\` (Xỉu: 1-3)\nCú pháp: \`${command} [số/all] [tai/xiu]\``, allowedMentions: { repliedUser: false } });
        }

        const pick = (choice === 'tai' || choice === 'tài') ? 'tai' : 'xiu';
        const roll = Math.floor(Math.random() * 6) + 1;
        const diceEmojis = ['', ...Array.from({ length: 6 }, (_, face) => emojiForKey(`dice${face + 1}`) || `[${face + 1}]`)];
        const result = roll >= 4 ? 'tai' : 'xiu';
        const resultLabel = result === 'tai' ? `Tài ${emojiForKey('error') || '[Đỏ]'}` : `Xỉu ${emojiForKey('dot_blue') || '[Xanh]'}`;

        if (pick === result) {
            userData.balance += bet;
            recordEconomyIncome(userId, message.guild?.id, bet, 'taixiu_win');
            addTransaction(userId, 'in', bet, 'Thắng tài xỉu');
            saveEconomy();
            return message.reply({ content: `${diceEmojis[roll]} Xúc xắc ra **${roll}** — ${resultLabel} → **ĐÚNG!** +**${bet.toLocaleString()} xu** 🎉\nSố dư: **${userData.balance.toLocaleString()} xu**`, allowedMentions: { repliedUser: false } });
        } else {
            userData.balance -= bet;
            addTransaction(userId, 'out', bet, 'Thua tài xỉu');
            saveEconomy();
            return message.reply({ content: `${diceEmojis[roll]} Xúc xắc ra **${roll}** — ${resultLabel} → **SAI!** -**${bet.toLocaleString()} xu** 💸\nSố dư: **${userData.balance.toLocaleString()} xu**`, allowedMentions: { repliedUser: false } });
        }
    }

    // 8. Đoán số: mig3 | midoanso — Đoán đúng số 1-10, thắng x5 cược
    if (command === 'mig3' || command === 'midoanso') {
        const banInfo = isMinigameBanned(userId);
        if (banInfo) {
            return message.reply({ 
                content: `🚫 **BẠN ĐÃ BỊ CẤM CHƠI MINIGAME!**\n📝 **Lý do:** ${banInfo.reason || 'Vi phạm quy định'}\n⏱️ **Thời điểm cấm:** <t:${Math.floor(banInfo.bannedAt / 1000)}:f>\n👑 *Vui lòng liên hệ Owner bot nếu có thắc mắc.*`,
                allowedMentions: { repliedUser: false } 
            });
        }
        const userData = getUserData(userId);
        const { bet, error } = parseBet(args[1], userData.balance);
        if (error) return message.reply({ content: error + `\nCú pháp: \`${command} [số/all] [số_đoán 1-10]\`\nThắng nhận **x5** số tiền cược!`, allowedMentions: { repliedUser: false } });

        const guess = parseInt(args[2]);
        if (!guess || isNaN(guess) || guess < 1 || guess > 10) {
            return message.reply({ content: `❌ Hãy đoán một số từ **1 đến 10**!\nCú pháp: \`${command} [số/all] [số_đoán]\`\nThắng nhận **x5** số tiền cược!`, allowedMentions: { repliedUser: false } });
        }

        const answer = Math.floor(Math.random() * 10) + 1;
        if (guess === answer) {
            const prize = bet * 5;
            userData.balance += prize;
            recordEconomyIncome(userId, message.guild?.id, prize, 'doanso_win');
            addTransaction(userId, 'in', prize, 'Thắng đoán số');
            saveEconomy();
            return message.reply({ content: `🎯 Con số bí ẩn là **${answer}** — Bạn đoán **${guess}** → **CHÍNH XÁC!** +**${prize.toLocaleString()} xu** (x5) 🎉\nSố dư: **${userData.balance.toLocaleString()} xu**`, allowedMentions: { repliedUser: false } });
        } else {
            userData.balance -= bet;
            addTransaction(userId, 'out', bet, 'Thua đoán số');
            saveEconomy();
            return message.reply({ content: `🎯 Con số bí ẩn là **${answer}** — Bạn đoán **${guess}** → **SAI!** -**${bet.toLocaleString()} xu** 💸\nSố dư: **${userData.balance.toLocaleString()} xu**`, allowedMentions: { repliedUser: false } });
        }
    }

    // 9. Bầu Cua Tôm Cá: mibc | mibaucua — Chọn con vật, tung 3 xúc xắc bầu cua
    //    - Có gõ tên con vật ngay (vd: mibc 1000 cua) => giữ cơ chế cũ, ra kết quả tức thì.
    //    - Không gõ tên con vật (vd: mibc 1000) => mở phiên chọn bằng REACTION EMOJI:
    //        • Có thể react NHIỀU con cùng lúc (cược riêng từng con).
    //        • Có 30 giây để react, sau 30s reaction thêm không được tính.
    //        • Không react con nào trong 30s => không mất/nhận xu (hoàn tiền).
    if (command === 'mibc' || command === 'mibaucua') {
        const banInfo = isMinigameBanned(userId);
        if (banInfo) {
            return message.reply({ 
                content: `🚫 **BẠN ĐÃ BỊ CẤM CHƠI MINIGAME!**\n📝 **Lý do:** ${banInfo.reason || 'Vi phạm quy định'}\n⏱️ **Thời điểm cấm:** <t:${Math.floor(banInfo.bannedAt / 1000)}:f>\n👑 *Vui lòng liên hệ Owner bot nếu có thắc mắc.*`,
                allowedMentions: { repliedUser: false } 
            });
        }
        const userData = getUserData(userId);
        const { bet, error } = parseBet(args[1], userData.balance);
        if (error) return message.reply({ content: error + `\nCú pháp: \`${command} [số/all] [bau/cua/tom/ca/ga/nai]\` hoặc \`${command} [số/all]\` để chọn bằng reaction`, allowedMentions: { repliedUser: false } });

        const animalNames = { bau: 'Bầu', cua: 'Cua', tom: 'Tôm', ca: 'Cá', ga: 'Gà', nai: 'Nai' };
        const animalEmojiKeys = { bau: 'pear', cua: 'crab', tom: 'shrimp', ca: 'fish', ga: 'chicken', nai: 'deer' };
        // Cố định ID cho phiên này: biểu cảm hiển thị/react/filter phải là cùng một đối tượng.
        const emojiOf = Object.fromEntries(Object.entries(animalEmojiKeys).map(([key, icon]) => [key, emojiForKey(icon)]));
        const emojiIds = Object.fromEntries(Object.entries(emojiOf).map(([key, value]) => [key, value.match(/^<a?:[^:]+:(\d+)>$/)?.[1] || null]));
        const symbols = Object.fromEntries(Object.entries(animalNames).map(([key, name]) => [key, `${emojiOf[key]} ${name}`.trim()]));
        const keys = Object.keys(symbols);
        let choice = args[2] ? args[2].toLowerCase() : null;
        if (choice === 'tôm') choice = 'tom';
        if (choice === 'cá') choice = 'ca';
        if (choice === 'gà') choice = 'ga';

        // ------ Chế độ cũ: đã gõ sẵn tên con vật => xử lý tức thì như trước ------
        if (choice) {
            if (!keys.includes(choice)) {
                return message.reply({ content: `❌ Chọn 1 trong 6 con: \`bau\` \`cua\` \`tom\` \`ca\` \`ga\` \`nai\`\nCú pháp: \`${command} [số/all] [con_vật]\``, allowedMentions: { repliedUser: false } });
            }

            const rollOnce = () => keys[Math.floor(Math.random() * keys.length)];
            const dice = [rollOnce(), rollOnce(), rollOnce()];
            const matches = dice.filter(d => d === choice).length;

            const diceText = dice.map(d => symbols[d]).join('  |  ');

            if (matches > 0) {
                const winAmount = bet * matches;
                userData.balance += winAmount;
                recordEconomyIncome(userId, message.guild?.id, winAmount, 'baucua_win');
                addTransaction(userId, 'in', winAmount, 'Thắng bầu cua');
                saveEconomy();
                return message.reply({ content: `🎲 Kết quả: ${diceText}\n🎉 Bạn đặt **${symbols[choice]}** → trúng **${matches}** viên! +**${winAmount.toLocaleString()} xu** (x${matches})\nSố dư: **${userData.balance.toLocaleString()} xu**`, allowedMentions: { repliedUser: false } });
            } else {
                userData.balance -= bet;
                addTransaction(userId, 'out', bet, 'Thua bầu cua');
                saveEconomy();
                return message.reply({ content: `🎲 Kết quả: ${diceText}\n💸 Bạn đặt **${symbols[choice]}** → không trúng viên nào! Mất **-${bet.toLocaleString()} xu**\nSố dư: **${userData.balance.toLocaleString()} xu**`, allowedMentions: { repliedUser: false } });
            }
        }

        // ------ Chế độ mới: chọn bằng REACTION EMOJI, có thể chọn nhiều con, 30 giây ------
        if (Object.values(emojiIds).some(id => !id)) {
            return message.reply({ content: `Bộ biểu cảm bầu cua đang được nạp. Bạn có thể đặt trực tiếp bằng \`${command} ${bet} bau\` (hoặc cua/tom/ca/ga/nai).`, allowedMentions: { repliedUser: false } });
        }
        const animalOrder = keys; // ['bau','cua','tom','ca','ga','nai']

        const setupEmbed = new EmbedBuilder()
            .setColor(0xF5A623)
            .setTitle('🎲 BẦU CUA TÔM CÁ — Chọn bằng Reaction')
            .setDescription(
                `${message.author}, hãy **react** vào emoji bên dưới để chọn (các) con vật muốn đặt cược.\n` +
                `💰 Mức cược: **${bet.toLocaleString()} xu** / mỗi con bạn chọn\n` +
                `✅ Có thể chọn **nhiều con** cùng lúc\n` +
                `⏱️ Thời gian chọn: **30 giây** — reaction sau 30 giây sẽ **không được tính**\n` +
                `🔄 Không react con nào → **hoàn tiền**, không mất/nhận xu\n\n` +
                animalOrder.map(k => symbols[k]).join('   ')
            )
            .setFooter({ text: 'Bầu Cua Tôm Cá — react để chọn, có hiệu lực trong 30s' });

        const setupMsg = await message.reply({ embeds: [setupEmbed], allowedMentions: { repliedUser: false } });

        for (const k of animalOrder) {
            try { await setupMsg.react(emojiIds[k]); } catch (e) { /* bỏ qua nếu bot thiếu quyền react */ }
        }

        const chosen = new Set();
        const filter = (reaction, reactUser) => reactUser.id === userId && Object.values(emojiIds).includes(reaction.emoji.id);
        const collector = setupMsg.createReactionCollector({ filter, time: 30_000 });

        collector.on('collect', (reaction) => {
            const key = animalOrder.find(k => emojiIds[k] === reaction.emoji.id);
            if (key) chosen.add(key);
        });

        collector.on('end', async () => {
            try { await setupMsg.reactions.removeAll(); } catch (e) { /* bỏ qua nếu bot thiếu quyền */ }

            // Lấy lại dữ liệu số dư mới nhất phòng khi thay đổi trong lúc chờ 30s
            const freshUserData = getUserData(userId);

            // Không chọn con nào sau 30s => hoàn tiền (không trừ/không cộng gì)
            if (chosen.size === 0) {
                const doneEmbed = new EmbedBuilder()
                    .setColor(0x95A5A6)
                    .setTitle('🎲 BẦU CUA TÔM CÁ — Hết giờ chọn')
                    .setDescription(`${message.author}, bạn không chọn con nào trong 30 giây → **hoàn tiền, không mất/nhận xu gì cả.**\nSố dư: **${freshUserData.balance.toLocaleString()} xu**`);
                return setupMsg.edit({ embeds: [doneEmbed] }).catch(() => {});
            }

            const totalBet = bet * chosen.size;
            if (totalBet > freshUserData.balance) {
                const doneEmbed = new EmbedBuilder()
                    .setColor(0xE74C3C)
                    .setTitle('🎲 BẦU CUA TÔM CÁ — Không đủ số dư')
                    .setDescription(`${message.author}, bạn chọn **${chosen.size}** con (cần **${totalBet.toLocaleString()} xu**) nhưng không đủ số dư → **hủy phiên, hoàn tiền.**\nSố dư: **${freshUserData.balance.toLocaleString()} xu**`);
                return setupMsg.edit({ embeds: [doneEmbed] }).catch(() => {});
            }

            const rollOnce = () => animalOrder[Math.floor(Math.random() * animalOrder.length)];
            const dice = [rollOnce(), rollOnce(), rollOnce()];
            const diceText = dice.map(d => symbols[d]).join('  |  ');

            let totalWin = 0;
            let totalLose = 0;
            const lines = [];
            for (const key of chosen) {
                const matches = dice.filter(d => d === key).length;
                if (matches > 0) {
                    const win = bet * matches;
                    totalWin += win;
                    lines.push(`${emojiOf[key]} ${symbols[key].split(' ')[1]}: trúng **${matches}** viên → +**${win.toLocaleString()} xu**`);
                } else {
                    totalLose += bet;
                    lines.push(`${emojiOf[key]} ${symbols[key].split(' ')[1]}: không trúng → -**${bet.toLocaleString()} xu**`);
                }
            }

            const net = totalWin - totalLose;
            freshUserData.balance += net;
            if (net > 0) {
                recordEconomyIncome(userId, message.guild?.id, net, 'baucua_win');
                addTransaction(userId, 'in', net, 'Thắng bầu cua');
            } else if (net < 0) {
                addTransaction(userId, 'out', Math.abs(net), 'Thua bầu cua');
            }
            saveEconomy();

            const resultEmbed = new EmbedBuilder()
                .setColor(net >= 0 ? 0x2ECC71 : 0xE74C3C)
                .setTitle('🎲 BẦU CUA TÔM CÁ — Kết quả')
                .setDescription(
                    `Kết quả xúc xắc: ${diceText}\n\n` +
                    lines.join('\n') +
                    `\n\n${net >= 0 ? '🎉' : '💸'} Tổng cộng: **${net >= 0 ? '+' : ''}${net.toLocaleString()} xu**\n` +
                    `Số dư: **${freshUserData.balance.toLocaleString()} xu**`
                );

            setupMsg.edit({ embeds: [resultEmbed] }).catch(() => {});
        });

        return;
    }

    // 10. Kéo Búa Giấy: mikbg | mikeobuagiay — Đấu tay đôi với Bot, thắng nhân đôi cược
    if (command === 'mikbg' || command === 'mikeobuagiay') {
        const banInfo = isMinigameBanned(userId);
        if (banInfo) {
            return message.reply({ 
                content: `🚫 **BẠN ĐÃ BỊ CẤM CHƠI MINIGAME!**\n📝 **Lý do:** ${banInfo.reason || 'Vi phạm quy định'}\n⏱️ **Thời điểm cấm:** <t:${Math.floor(banInfo.bannedAt / 1000)}:f>\n👑 *Vui lòng liên hệ Owner bot nếu có thắc mắc.*`,
                allowedMentions: { repliedUser: false } 
            });
        }
        const userData = getUserData(userId);
        const { bet, error } = parseBet(args[1], userData.balance);
        if (error) return message.reply({ content: error + `\nCú pháp: \`${command} [số/all] [keo/bua/giay]\``, allowedMentions: { repliedUser: false } });

        const moves = { keo: '✌️ Kéo', bua: '✊ Búa', giay: '✋ Giấy' };
        const keys = Object.keys(moves);
        let choice = args[2] ? args[2].toLowerCase() : null;
        if (choice === 'giấy') choice = 'giay';
        if (choice === 'kéo') choice = 'keo';
        if (choice === 'búa') choice = 'bua';
        if (!choice || !keys.includes(choice)) {
            return message.reply({ content: `❌ Chọn 1 trong 3: \`keo\` (Kéo) / \`bua\` (Búa) / \`giay\` (Giấy)\nCú pháp: \`${command} [số/all] [lựa_chọn]\``, allowedMentions: { repliedUser: false } });
        }

        const beats = { keo: 'giay', bua: 'keo', giay: 'bua' }; // key thắng value tương ứng
        const botMove = keys[Math.floor(Math.random() * keys.length)];

        const outcome = choice === botMove ? 'draw' : (beats[choice] === botMove ? 'win' : 'lose');

        const resultLine = `Bạn: ${moves[choice]}  —  Bot: ${moves[botMove]}`;

        if (outcome === 'win') {
            userData.balance += bet;
            recordEconomyIncome(userId, message.guild?.id, bet, 'keobuagiay_win');
            addTransaction(userId, 'in', bet, 'Thắng kéo búa giấy');
            saveEconomy();
            return message.reply({ content: `${resultLine}\n🎉 Bạn thắng! +**${bet.toLocaleString()} xu**\nSố dư: **${userData.balance.toLocaleString()} xu**`, allowedMentions: { repliedUser: false } });
        } else if (outcome === 'draw') {
            return message.reply({ content: `${resultLine}\n🤝 Hòa! Không mất/nhận xu.\nSố dư: **${userData.balance.toLocaleString()} xu**`, allowedMentions: { repliedUser: false } });
        } else {
            userData.balance -= bet;
            addTransaction(userId, 'out', bet, 'Thua kéo búa giấy');
            saveEconomy();
            return message.reply({ content: `${resultLine}\n💸 Bạn thua! -**${bet.toLocaleString()} xu**\nSố dư: **${userData.balance.toLocaleString()} xu**`, allowedMentions: { repliedUser: false } });
        }
    }

    // 11. Máy Kéo Slot: misl | mislot — Quay 3 ô, trúng 2-3 ký hiệu giống nhau ăn tiền theo hệ số
    if (command === 'misl' || command === 'mislot') {
        const banInfo = isMinigameBanned(userId);
        if (banInfo) {
            return message.reply({ 
                content: `🚫 **BẠN ĐÃ BỊ CẤM CHƠI MINIGAME!**\n📝 **Lý do:** ${banInfo.reason || 'Vi phạm quy định'}\n⏱️ **Thời điểm cấm:** <t:${Math.floor(banInfo.bannedAt / 1000)}:f>\n👑 *Vui lòng liên hệ Owner bot nếu có thắc mắc.*`,
                allowedMentions: { repliedUser: false } 
            });
        }
        const userData = getUserData(userId);
        const { bet, error } = parseBet(args[1], userData.balance);
        if (error) return message.reply({ content: error + `\nCú pháp: \`${command} [số/all]\``, allowedMentions: { repliedUser: false } });

        // Hệ số thưởng khi trúng 3 ký hiệu giống nhau (thấp → cao)
        const REEL = [
            { s: '🍒', mult: 2 }, { s: '🍋', mult: 3 }, { s: '🍇', mult: 4 },
            { s: '🔔', mult: 5 }, { s: '💎', mult: 7 }, { s: '7️⃣', mult: 10 }
        ];
        const spinOnce = () => REEL[Math.floor(Math.random() * REEL.length)];

        const spin = [spinOnce(), spinOnce(), spinOnce()];
        const isTriple = spin[0].s === spin[1].s && spin[1].s === spin[2].s;
        const isDouble = !isTriple && (spin[0].s === spin[1].s || spin[1].s === spin[2].s || spin[0].s === spin[2].s);

        const spinText = spin.map(x => x.s).join('  ');

        if (isTriple) {
            const winAmount = bet * 10;
            const netWin = winAmount - bet;
            userData.balance += netWin;
            recordEconomyIncome(userId, message.guild?.id, netWin, 'slot_win');
            addTransaction(userId, 'in', netWin, 'Thắng nổ hũ Slot (x10)');
            saveEconomy();
            return message.reply({ content: `🎰 | ${spinText} |\n🎉 **NỔ HŨ 3 KÝ HIỆU!** +**${winAmount.toLocaleString()} xu** (x10)\nSố dư: **${userData.balance.toLocaleString()} xu**`, allowedMentions: { repliedUser: false } });
        } else if (isDouble) {
            const winAmount = bet * 3;
            const netWin = winAmount - bet;
            userData.balance += netWin;
            recordEconomyIncome(userId, message.guild?.id, netWin, 'slot_win');
            addTransaction(userId, 'in', netWin, 'Thắng cặp đôi Slot (x3)');
            saveEconomy();
            return message.reply({ content: `🎰 | ${spinText} |\n🎉 Trúng cặp đôi — +**${winAmount.toLocaleString()} xu** (x3).\nSố dư: **${userData.balance.toLocaleString()} xu**`, allowedMentions: { repliedUser: false } });
        } else {
            userData.balance -= bet;
            addTransaction(userId, 'out', bet, 'Thua quay hũ Slot');
            saveEconomy();
            return message.reply({ content: `🎰 | ${spinText} |\n💸 Không trúng gì cả! Mất **-${bet.toLocaleString()} xu**\nSố dư: **${userData.balance.toLocaleString()} xu**`, allowedMentions: { repliedUser: false } });
        }
    }

    // 11b. Xóc Đĩa: mixd | mixocdia — Lắc 4 đĩa, mỗi đĩa 1 mặt Đỏ/Trắng, đặt Chẵn/Lẻ số mặt Đỏ, thắng nhân đôi cược
    if (command === 'mixd' || command === 'mixocdia') {
        const banInfo = isMinigameBanned(userId);
        if (banInfo) {
            return message.reply({ 
                content: `🚫 **BẠN ĐÃ BỊ CẤM CHƠI MINIGAME!**\n📝 **Lý do:** ${banInfo.reason || 'Vi phạm quy định'}\n⏱️ **Thời điểm cấm:** <t:${Math.floor(banInfo.bannedAt / 1000)}:f>\n👑 *Vui lòng liên hệ Owner bot nếu có thắc mắc.*`,
                allowedMentions: { repliedUser: false } 
            });
        }
        const userData = getUserData(userId);
        const { bet, error } = parseBet(args[1], userData.balance);
        if (error) return message.reply({ content: error + `\nCú pháp: \`${command} [số/all] [chan/le]\``, allowedMentions: { repliedUser: false } });

        let choice = args[2] ? args[2].toLowerCase() : null;
        if (choice === 'chẵn') choice = 'chan';
        if (choice === 'lẻ') choice = 'le';
        if (choice !== 'chan' && choice !== 'le') {
            return message.reply({ content: `❌ Chọn \`chan\` (Chẵn) hoặc \`le\` (Lẻ)!\nCú pháp: \`${command} [số/all] [chan/le]\``, allowedMentions: { repliedUser: false } });
        }

        const rollDisc = () => (Math.random() < 0.5 ? '🔴' : '⚪');
        const discs = [rollDisc(), rollDisc(), rollDisc(), rollDisc()];
        const redCount = discs.filter(d => d === '🔴').length;
        const result = redCount % 2 === 0 ? 'chan' : 'le';

        const discsText = discs.map(disc => disc === '🔴'
            ? (emojiForKey('error') || '[Đỏ]') : (emojiForKey('dot_white') || '[Trắng]')).join(' ');
        const resultLabel = result === 'chan' ? `Chẵn (${redCount} đỏ)` : `Lẻ (${redCount} đỏ)`;

        if (choice === result) {
            userData.balance += bet;
            recordEconomyIncome(userId, message.guild?.id, bet, 'xocdia_win');
            addTransaction(userId, 'in', bet, 'Thắng xóc đĩa');
            saveEconomy();
            return message.reply({ content: `🥣 Đĩa lắc ra: ${discsText}\n${resultLabel} → **ĐÚNG!** +**${bet.toLocaleString()} xu** 🎉\nSố dư: **${userData.balance.toLocaleString()} xu**`, allowedMentions: { repliedUser: false } });
        } else {
            userData.balance -= bet;
            addTransaction(userId, 'out', bet, 'Thua xóc đĩa');
            saveEconomy();
            return message.reply({ content: `🥣 Đĩa lắc ra: ${discsText}\n${resultLabel} → **SAI!** -**${bet.toLocaleString()} xu** 💸\nSố dư: **${userData.balance.toLocaleString()} xu**`, allowedMentions: { repliedUser: false } });
        }
    }

    // 11c. Blackjack: mibj | miblackjack — Xì dách kiểu Mỹ, tương tác bằng nút bấm (Rút/Dừng/Nhân đôi)
    if (command === 'mibj' || command === 'miblackjack') {
        const banInfo = isMinigameBanned(userId);
        if (banInfo) {
            return message.reply({ 
                content: `🚫 **BẠN ĐÃ BỊ CẤM CHƠI MINIGAME!**\n📝 **Lý do:** ${banInfo.reason || 'Vi phạm quy định'}\n⏱️ **Thời điểm cấm:** <t:${Math.floor(banInfo.bannedAt / 1000)}:f>\n👑 *Vui lòng liên hệ Owner bot nếu có thắc mắc.*`,
                allowedMentions: { repliedUser: false } 
            });
        }
        if (!message.channel.permissionsFor(client.user).has(PermissionFlagsBits.EmbedLinks)) {
            return message.reply({ content: '❌ **LỖI:** Bot đang thiếu quyền `Nhúng Liên Kết (Embed Links)` trong kênh này nên không thể hiển thị bàn chơi Blackjack! Vui lòng nhờ Quản trị viên cấp quyền cho bot.', allowedMentions: { repliedUser: false } }).catch(() => null);
        }
        const userData = getUserData(userId);

        if (blackjackGames.has(userId)) {
            return message.reply({ content: `❌ Bạn đang có 1 ván Blackjack chưa xong! Hãy bấm nút trên tin nhắn cũ để tiếp tục.`, allowedMentions: { repliedUser: false } });
        }

        const { bet, error } = parseBet(args[1], userData.balance);
        if (error) return message.reply({ content: error + `\nCú pháp: \`${command} [số/all]\``, allowedMentions: { repliedUser: false } });

        // Trừ tiền cược ngay (giữ cọc), hoàn/trả lại khi ván kết thúc
        userData.balance -= bet;
        saveEconomy();

        const deck = bjCreateDeck();
        const playerHand = [bjDraw(deck), bjDraw(deck)];
        const dealerHand = [bjDraw(deck), bjDraw(deck)];

        const game = {
            userId, username: message.author.username, guildId: message.guild.id,
            deck, playerHand, dealerHand, totalBet: bet, doubled: false, timeoutHandle: null,
        };
        blackjackGames.set(userId, game);

        const pXiban = bjIsXiban(playerHand);
        const pXilat = bjIsXilat(playerHand);
        const dXiban = bjIsXiban(dealerHand);
        const dXilat = bjIsXilat(dealerHand);

        const instantEnd = pXiban || pXilat || dXiban || dXilat;

        let sent;
        try {
            sent = await message.reply(bjBuildPayload(game, { interactive: !instantEnd }));
        } catch (err) {
            blackjackGames.delete(userId);
            userData.balance += bet;
            saveEconomy();
            if (err.code === 50013) {
                message.channel.send({ content: `❌ **LỖI:** Bot bị thiếu quyền gửi Bảng Nhúng (Embed Links) nên không thể hiển thị ván bài Blackjack! Vui lòng nhờ Quản trị viên cấp quyền.\\n(Hệ thống đã tự động hoàn lại **${bet.toLocaleString()} xu** cược cho bạn).` }).catch(() => null);
            }
            console.error('❌ Không gửi được tin nhắn Blackjack, đã hoàn tiền cược:', err.message);
            return;
        }

        game.message = sent;
        if (instantEnd) {
            let outcome = 'lose';
            if (pXiban && !dXiban) outcome = 'xiban';
            else if (pXiban && dXiban) outcome = 'push';
            else if (dXiban) outcome = 'lose'; // Nhà cái xì bàn, nhà con xì lát cũng thua
            else if (pXilat && !dXilat) outcome = 'xilat';
            else if (pXilat && dXilat) outcome = 'push';
            return bjEndGame(game, sent, outcome);
        }

        // Tự động Dừng nếu không bấm nút sau 60 giây
        game.timeoutHandle = setTimeout(() => {
            bjEndGame(game, sent).catch(() => null);
        }, 60_000);

        return;
    }

    // ==========================================
    // ⛏️ LỆNH ĐÀO KIM CƯƠNG: midao | midaokimcuong | mimines | mimine
    // ==========================================
    if (command === 'midao' || command === 'midaokimcuong' || command === 'mimines' || command === 'mimine') {
        const banInfo = isMinigameBanned(userId);
        if (banInfo) {
            return message.reply({ 
                content: `🚫 **BẠN ĐÃ BỊ CẤM CHƠI MINIGAME!**\n📝 **Lý do:** ${banInfo.reason || 'Vi phạm quy định'}`, 
                allowedMentions: { repliedUser: false } 
            });
        }

        const userData = getUserData(userId);

        // NẾU KHÔNG NHẬP TIỀN CƯỢC -> CHẾ ĐỘ ĐÀO KHOÁNG SẢN MIỄN PHÍ VÀO KHO ĐỒ (Chỉ khi gõ lệnh midao)
        if (!args[1]) {
            if (command !== 'midao') {
                return message.reply({
                    content: `❌ Bạn chưa nhập số tiền cược!\n💡 **Cách chơi Đào Kim Cương (Mines 3x3 chuẩn OwO):**\nCú pháp: \`${command} [số_tiền/all] [số_bom (1-8)]\`\nVí dụ: \`${command} 50k 1\` hoặc \`${command} 50000 3\``,
                    allowedMentions: { repliedUser: false }
                });
            }
            const now = Date.now();
            const cooldown = 60 * 1000; // 60 giây
            if (userData.lastDaoKhoangSan && now - userData.lastDaoKhoangSan < cooldown) {
                const leftSec = Math.ceil((cooldown - (now - userData.lastDaoKhoangSan)) / 1000);
                return message.reply(`⏳ Thể lực của bạn đang hồi phục! Hãy chờ **${leftSec} giây** nữa để đào khoáng sản tiếp nhé.\n💡 *Mẹo: Muốn cược xu săn mỏ kim cương 3x3 chuẩn OwO, hãy gõ \`${command} [tiền_cược/all] [số_bom]\`!*`);
            }
            userData.lastDaoKhoangSan = now;
            if (!userData.inventory) userData.inventory = {};

            const MINERAL_POOLS = [
                { key: 'kim_cuong', name: 'Kim Cương Thô 💎', rarity: 'Huyền Thoại', color: 0x00FFA3, rate: 0.12, priceRange: '25,000 - 50,000 xu' },
                { key: 'hong_ngoc', name: 'Hồng Ngọc Cổ 🔴', rarity: 'Sử Thi', color: 0xE74C3C, rate: 0.20, priceRange: '15,000 - 30,000 xu' },
                { key: 'quang_vang', name: 'Quặng Vàng 🪙', rarity: 'Hiếm', color: 0xF1C40F, rate: 0.28, priceRange: '8,000 - 18,000 xu' },
                { key: 'quang_sat', name: 'Quặng Sắt 🪨', rarity: 'Thường', color: 0x95A5A6, rate: 0.25, priceRange: '3,000 - 7,000 xu' },
                { key: 'da_cuoi', name: 'Đá Cuội / Thạch Anh 🪨', rarity: 'Phổ Thông', color: 0x7F8C8D, rate: 0.15, priceRange: '1,000 - 2,500 xu' }
            ];

            const rand = Math.random();
            let cumRate = 0;
            let chosen = MINERAL_POOLS[MINERAL_POOLS.length - 1];
            for (const m of MINERAL_POOLS) {
                cumRate += m.rate;
                if (rand <= cumRate) {
                    chosen = m;
                    break;
                }
            }

            userData.inventory[chosen.key] = (userData.inventory[chosen.key] || 0) + 1;
            saveEconomy();

            const mineFreeEmbed = new EmbedBuilder()
                .setColor(chosen.color)
                .setTitle('⛏️ KHAI THÁC KHOÁNG SẢN THÀNH CÔNG!')
                .setDescription(
                    `🎉 **${message.author.username}** đã vác cuốc vào hang sâu và khai thác được:\n\n` +
                    `✨ **${chosen.name}**\n` +
                    `• **Phẩm cấp:** \`${chosen.rarity}\`\n` +
                    `• **Giá trị ước tính:** \`${chosen.priceRange}\`\n\n` +
                    `📦 Đã cất vào kho đồ! Dùng \`mikho\` (hoặc \`mikho bán\`) để bán lấy xu.\n` +
                    `🎲 *Thử vận may cược xu tại hầm mỏ 3x3 chuẩn OwO: \`${command} 50000 1\` hoặc \`${command} all\`!*`
                )
                .setThumbnail(message.author.displayAvatarURL())
                .setFooter({ text: 'Cooldown khai thác: 60s' })
                .setTimestamp();

            return message.reply({ embeds: [mineFreeEmbed] });
        }

        // CHẾ ĐỘ CƯỢC XU ĐÀO KIM CƯƠNG TRÊN BÀN 3x3 (CHUẨN OWO BOT)
        if (diamondMineGames.has(userId)) {
            return message.reply({ content: '❌ Bạn đang có 1 ván Đào Kim Cương chưa hoàn tất! Hãy tiếp tục đào hoặc bấm Cash Out ở tin nhắn cũ.', allowedMentions: { repliedUser: false } });
        }

        const { bet, error } = parseBetGlobal(args[1], userData.balance);
        if (error) return message.reply({ content: error + `\nCú pháp: \`${command} [số_tiền/all] [số_bom (1-8)]\``, allowedMentions: { repliedUser: false } });

        let minesCount = 1;
        if (args[2]) {
            const parsedM = parseInt(args[2], 10);
            if (!isNaN(parsedM) && parsedM >= 1 && parsedM <= 8) {
                minesCount = parsedM;
            } else {
                return message.reply({ content: '❌ Số lượng bom phải từ 1 đến 8 quả!', allowedMentions: { repliedUser: false } });
            }
        }

        userData.balance -= bet;
        saveEconomy();

        const game = createMineGame(userId, message.guild.id, bet, minesCount);
        diamondMineGames.set(userId, game);

        const rows = buildMineGridRows(game);
        const embed = buildMineEmbed(game, 'playing');

        const sent = await message.reply({ embeds: [embed], components: rows, allowedMentions: { repliedUser: false } }).catch(err => {
            userData.balance += bet;
            saveEconomy();
            diamondMineGames.delete(userId);
            return null;
        });

        if (!sent) return;
        game.message = sent;

        game.timeoutHandle = setTimeout(async () => {
            if (diamondMineGames.get(userId) === game) {
                diamondMineGames.delete(userId);
                game.isGameOver = true;
                if (game.diamondsFound > 0) {
                    const autoWin = game.currentCashOut;
                    const uData = getUserData(userId);
                    uData.balance += autoWin;
                    saveEconomy();
                    const timeoutEmbed = buildMineEmbed(game, 'cashed_out');
                    await sent.edit({ embeds: [timeoutEmbed], components: buildMineGridRows(game) }).catch(() => null);
                } else {
                    const uData = getUserData(userId);
                    uData.balance += game.bet; // hoàn cược
                    saveEconomy();
                    const cancelEmbed = new EmbedBuilder()
                        .setColor(0x2B2D31)
                        .setDescription(`⏰ <@${game.userId}> **hết thời gian thao tác!** Đã hủy ván và hoàn trả \`${game.bet.toLocaleString()} xu\``);
                    await sent.edit({ embeds: [cancelEmbed], components: buildMineGridRows(game) }).catch(() => null);
                }
            }
        }, 60_000);

        return;
    }

    // ==========================================
    // 🎴 LỆNH CAO THẤP (HI-LO): micaothap | mict
    // ==========================================
    if (command === 'micaothap' || command === 'mict') {
        const banInfo = isMinigameBanned(userId);
        if (banInfo) {
            return message.reply({ 
                content: `🚫 **BẠN ĐÃ BỊ CẤM CHƠI MINIGAME!**\n📝 **Lý do:** ${banInfo.reason || 'Vi phạm quy định'}`, 
                allowedMentions: { repliedUser: false } 
            });
        }

        const userData = getUserData(userId);
        if (highLowGames.has(userId)) {
            return message.reply({ content: '❌ Bạn đang có 1 ván bài Cao Thấp chưa xong! Hãy bấm nút ở tin nhắn cũ để tiếp tục.', allowedMentions: { repliedUser: false } });
        }

        const { bet, error } = parseBet(args[1], userData.balance);
        if (error) return message.reply({ content: error + `\nCú pháp: \`${command} [số_tiền/all]\``, allowedMentions: { repliedUser: false } });

        userData.balance -= bet;
        saveEconomy();

        const deck = hiloCreateDeck();
        const startCard = hiloDraw(deck);

        const game = {
            userId,
            guildId: message.guild.id,
            bet,
            deck,
            currentCard: startCard,
            streak: 0,
            currentMultiplier: 1.0,
            history: [startCard.label],
            message: null,
            timeoutHandle: null
        };
        highLowGames.set(userId, game);

        const embed = buildHiLoEmbed(game, 'Lá bài khởi đầu đã lật! Hãy dự đoán lá tiếp theo **Cao Hơn** hay **Thấp Hơn**.');
        const rows = buildHiLoControls(game, false);

        const sent = await message.reply({ embeds: [embed], components: rows, allowedMentions: { repliedUser: false } }).catch(err => {
            userData.balance += bet;
            saveEconomy();
            highLowGames.delete(userId);
            return null;
        });

        if (!sent) return;
        game.message = sent;
        scheduleHiLoTimeout(game, sent);

        return;
    }

    // ==========================================
    // 😄 LỆNH miaddemoji — Thêm emoji bằng prefix
    // ==========================================
    if (command === 'miaddemoji') {
        const expressionPermission = PermissionFlagsBits.ManageGuildExpressions;
        if (!message.member?.permissions.has(expressionPermission)) return message.reply('❌ Bạn cần quyền Quản lý biểu cảm máy chủ.');
        if (!message.guild.members.me?.permissions.has(expressionPermission)) return message.reply('❌ Bot cần quyền Quản lý biểu cảm máy chủ.');
        const attachment = message.attachments.first();
        const source = args[1];
        if (!source && !attachment) return message.reply('📖 Dùng `miaddemoji <emoji/link ảnh/trang emoji.gg hoặc discadia> [tên]`, hoặc đính kèm ảnh.');
        try {
            const image = await importEmojiImage(source, { attachment, name: args[2], cache: client.emojis.cache });
            const emoji = await message.guild.emojis.create({ attachment: image.buffer, name: image.name, reason: `Thêm emoji bởi ${message.author.id}` });
            return message.reply(`✅ Đã thêm ${emoji} • \`:${emoji.name}:\``);
        } catch (error) {
            const detail = error.code === 30008 ? 'Máy chủ đã hết chỗ emoji.' : error.code === 50013 ? 'Bot thiếu quyền thêm emoji.' : error.message;
            return message.reply(`❌ Không thể thêm emoji: ${detail}`);
        }
    }

    if (command === 'misay' || command === 'mis') {
        const hasPermission = message.member.permissions.has(PermissionFlagsBits.ManageGuild) || message.member.permissions.has(PermissionFlagsBits.ManageMessages);

        if (!hasPermission) {
            const warnMsg = await message.reply({ content: '❌ Bạn không có quyền sử dụng lệnh thông báo này!', allowedMentions: { repliedUser: false } }).catch(() => null);
            setTimeout(() => { 
                if (warnMsg) warnMsg.delete().catch(() => null);
                message.delete().catch(() => null);
            }, 4000);
            return;
        }

        const announceText = message.content.slice(args[0].length).trim();
        if (!announceText) {
            const warnMsg = await message.reply({ 
                content: `❌ Vui lòng nhập nội dung cần thông báo!\nCú pháp: \`${command} [nội dung thông báo]\``, 
                allowedMentions: { repliedUser: false } 
            }).catch(() => null);
            setTimeout(() => { 
                if (warnMsg) warnMsg.delete().catch(() => null);
                message.delete().catch(() => null);
            }, 4000);
            return;
        }

        await message.delete().catch(() => null);
        return message.channel.send({ content: announceText });
    }

    // 8. Lệnh phát nhạc bằng prefix: miplay hoặc mipl [tên bài hát / link YouTube]
    if (command === 'midj') {
        // Chỉ admin / quản lý server được cấu hình
        if (!message.member.permissions.has(PermissionFlagsBits.ManageGuild) && !message.member.permissions.has(PermissionFlagsBits.Administrator)) {
            return message.reply({ content: '❌ Bạn cần quyền **Quản lý máy chủ** để cấu hình nhạc.', allowedMentions: { repliedUser: false } });
        }
        const rest = message.content.slice(args[0].length).trim();
        const spaceIdx = rest.indexOf(' ');
        const sub = (spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)).toLowerCase();
        const val = (spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1)).trim();
        const cfg = musicStore.getGuildConfig(message.guild.id);
        const noticeV2 = (title, body, accent) => message.reply({ embeds: [buildMusicNoticeContainer(title, body, accent)], allowedMentions: { repliedUser: false } }).catch(() => null);

        if (!sub || sub === 'xem') {
            const djText = cfg.djRoleId ? `<@&${cfg.djRoleId}>` : '*chưa đặt*';
            return noticeV2('Cấu hình nhạc của server', `**DJ role:** ${djText}\n**Âm lượng mặc định:** \`${Math.round((cfg.defaultVolume ?? 1) * 100)}%\`\n\n-# \`midj role @role\` · \`midj role off\` · \`midj amluong 80\``, 0x5865F2);
        }
        if (sub === 'role') {
            if (!val || val.toLowerCase() === 'off' || val.toLowerCase() === 'tat') {
                musicStore.setGuildConfig(message.guild.id, { djRoleId: null });
                return noticeV2('Đã gỡ DJ role', 'Quyền điều khiển trở về **chỉ người mở panel**.', 0x99AAB5);
            }
            const roleId = val.match(/\d{5,}/)?.[0];
            const role = roleId ? message.guild.roles.cache.get(roleId) : null;
            if (!role) return noticeV2('Không tìm thấy vai trò', 'Hãy tag vai trò: `midj role @DJ` hoặc `midj role off` để gỡ.', 0xF1C40F);
            musicStore.setGuildConfig(message.guild.id, { djRoleId: role.id });
            return noticeV2('Đã đặt DJ role', `Từ giờ chỉ <@&${role.id}>, quản trị viên và người mở panel mới điều khiển được nhạc.`, 0x57F287);
        }
        if (sub === 'amluong' || sub === 'volume' || sub === 'vol') {
            const pct = parseInt(val, 10);
            if (isNaN(pct) || pct < 0 || pct > 150) return noticeV2('Giá trị không hợp lệ', 'Nhập số từ 0 đến 150. Ví dụ: `midj amluong 80`.', 0xF1C40F);
            musicStore.setGuildConfig(message.guild.id, { defaultVolume: Math.max(0, Math.min(1.5, pct / 100)) });
            return noticeV2('Đã đặt âm lượng mặc định', `Các bài phát mới sẽ bắt đầu ở **${pct}%**.`, 0x57F287);
        }
        return noticeV2('Lệnh DJ không hợp lệ', 'Các lệnh: `xem`, `role @role` / `role off`, `amluong <0-150>`.', 0xF1C40F);
    }

    // 📻 Autoplay radio & 🔁 24/7 qua prefix (đồng nhất với nút panel)
    if (command === 'miautoplay' || command === 'miradio' || command === 'mi247' || command === 'mistay') {
        const noticeV2 = (title, body, accent) => message.reply({ embeds: [buildMusicNoticeContainer(title, body, accent)], allowedMentions: { repliedUser: false } }).catch(() => null);
        const mq = musicQueues.get(message.guild.id);
        if (!mq) return noticeV2('Chưa phát nhạc', 'Hãy phát một bài trước bằng `miplay <tên/link>`.', 0xF1C40F);
        if (!canControlMusic(message.guild.id, message.member, mq)) {
            return noticeV2('Bạn không có quyền', 'Chỉ **DJ**, quản trị viên hoặc người mở panel mới đổi chế độ phát.', 0xF1C40F);
        }
        if (command === 'miautoplay' || command === 'miradio') {
            mq.autoplay = !mq.autoplay;
            if (mq.autoplay && !mq.lastSeed && mq.current) mq.lastSeed = mq.current;
            persistSession(message.guild.id);
            if (mq.nowPlayingMessage) refreshMusicPanel(mq).catch(() => null);
            return noticeV2(
                mq.autoplay ? 'Đã bật Autoplay radio' : 'Đã tắt Autoplay radio',
                mq.autoplay ? 'Hết hàng đợi bot sẽ **tự phát bài liên quan**.' : 'Bot sẽ **dừng** khi hết hàng đợi.',
                mq.autoplay ? 0x57F287 : 0x99AAB5
            );
        }
        // mi247 / mistay
        mq.stay247 = !mq.stay247;
        persistSession(message.guild.id);
        if (mq.nowPlayingMessage) refreshMusicPanel(mq).catch(() => null);
        return noticeV2(
            mq.stay247 ? 'Đã bật chế độ 24/7' : 'Đã tắt chế độ 24/7',
            mq.stay247 ? 'Bot **ở lại kênh** dù không còn ai nghe hoặc hết bài.' : 'Bot **tự rời kênh** khi không còn ai nghe hoặc sau 2 phút hết bài.',
            mq.stay247 ? 0x57F287 : 0x99AAB5
        );
    }

    // 🎚️ Hiệu ứng âm thanh qua prefix: mihieuung / mifx [tên]. Không có tên -> mở menu chọn.
    if (command === 'mihieuung' || command === 'mifx' || command === 'mieffect') {
        const reply = (payload) => message.reply({ ...payload, allowedMentions: { repliedUser: false } }).catch(() => null);
        const noticeV2 = (title, body, accent) => reply({ embeds: [buildMusicNoticeContainer(title, body, accent)] });
        const mq = musicQueues.get(message.guild.id);
        if (!mq || !mq.current) return noticeV2('Chưa phát nhạc', 'Hãy phát một bài trước bằng `miplay <tên/link>`.', 0xF1C40F);
        if (!canControlMusic(message.guild.id, message.member, mq)) {
            return noticeV2('Bạn không có quyền', 'Chỉ **DJ**, quản trị viên hoặc người mở panel mới đổi hiệu ứng.', 0xF1C40F);
        }
        const rest = message.content.slice(args[0].length).trim().toLowerCase();
        if (!rest) {
            // Không tham số -> liệt kê hiệu ứng
            const list = Object.entries(AUDIO_EFFECTS).map(([k, ef]) => `• \`${k}\` — ${ef.label}`).join('\n');
            return noticeV2('Hiệu ứng âm thanh', `Hiện tại: **${AUDIO_EFFECTS[mq.effect || 'none'].label}**\n\n${list}\n\n-# Dùng: \`mifx bassboost\`, \`mifx none\` để tắt.`, 0x9B59B6);
        }
        if (!AUDIO_EFFECTS[rest]) {
            return noticeV2('Không có hiệu ứng đó', `Các hiệu ứng: ${Object.keys(AUDIO_EFFECTS).map(k => `\`${k}\``).join(', ')}.`, 0xF1C40F);
        }
        const result = await changeMusicEffect(message.guild.id, rest, { expectedTrack: mq.current });
        if (!result?.applied) return;
        if (mq.nowPlayingMessage) refreshMusicPanel(mq).catch(() => null);
        return noticeV2('Đã đổi hiệu ứng', `Đang dùng **${AUDIO_EFFECTS[rest].label}** từ vị trí \`${formatDuration(result.positionSec)}\`.`, 0x57F287);
    }

    // 🎤 Lời bài hát qua prefix: miloi / milyrics [tên bài]. Không tên -> lấy bài đang phát.
    if (command === 'miloi' || command === 'milyrics' || command === 'miloibaihat') {
        const rest = message.content.slice(args[0].length).trim();
        const mq = musicQueues.get(message.guild.id);
        let seedTrack;
        if (rest) seedTrack = { title: rest, duration: 0 };
        else if (mq && mq.current) seedTrack = mq.current;
        else {
            return message.reply({ embeds: [buildMusicNoticeContainer('Không có bài để tra lời', 'Hãy phát một bài trước, hoặc dùng `miloi <tên bài>`.', 0xF1C40F)], allowedMentions: { repliedUser: false } }).catch(() => null);
        }
        const thinking = await message.reply({ embeds: [buildMusicNoticeContainer('Đang tìm lời...', `Đang tra lời cho **${seedTrack.title}**.`, 0x5865F2)], allowedMentions: { repliedUser: false } }).catch(() => null);
        const lyr = await fetchLyrics(seedTrack);
        if (!lyr || (!lyr.plain && !lyr.synced)) {
            const p = { embeds: [buildMusicNoticeContainer('Không tìm thấy lời', `Không tìm được lời cho **${seedTrack.title}**.\n> Thử: \`miloi tên nghệ sĩ - tên bài\`.`, 0xF1C40F)] };
            return thinking ? thinking.edit(p).catch(() => null) : message.reply({ ...p, allowedMentions: { repliedUser: false } }).catch(() => null);
        }
        const heading = `${lyr.artistName ? lyr.artistName + ' — ' : ''}${lyr.trackName}`;
        const payload = buildLyricsPayload(heading, lyr.plain || lyr.synced, 'Nguồn: lrclib.net');
        return thinking ? thinking.edit(payload).catch(() => null) : message.reply({ ...payload, allowedMentions: { repliedUser: false } }).catch(() => null);
    }

    if (command === 'mialbum' || command === 'mial') {
        const rest = message.content.slice(args[0].length).trim();
        const spaceIdx = rest.indexOf(' ');
        const sub = (spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)).toLowerCase();
        const albumName = (spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1)).trim();
        const uid = message.author.id;
        const reply = (payload) => message.reply({ ...payload, allowedMentions: { repliedUser: false } }).catch(() => null);
        const noticeV2 = (title, body, accent) => reply({ embeds: [buildMusicNoticeContainer(title, body, accent)] });

        if (!sub || sub === 'xem' || sub === 'list') {
            if (albumName) {
                const album = musicStore.getAlbum(uid, albumName);
                if (!album) return noticeV2('Không tìm thấy album', `Bạn chưa có album tên **${albumName}**.`, 0xF1C40F);
                const p = buildAlbumDetailPayload(albumName, album);
                return reply({ components: p.components });
            }
            const names = musicStore.getAlbumNames(uid);
            return reply({ embeds: [buildAlbumListContainer(names, (n) => (musicStore.getAlbum(uid, n) || []).length)] });
        }
        if (sub === 'tao') {
            const res = musicStore.createAlbum(uid, albumName);
            if (!res.ok) return noticeV2('Không tạo được album', albumCreateErrorText(res.reason), 0xF1C40F);
            return noticeV2('Đã tạo album', `Album **${res.name}** đã sẵn sàng. Thêm bài bằng \`mialbum them ${res.name}\` khi đang nghe nhạc.`, 0x57F287);
        }
        if (sub === 'them' || sub === 'add') {
            const mq = musicQueues.get(message.guild.id);
            if (!mq || !mq.current) return noticeV2('Không có bài đang phát', 'Hãy phát một bài trước, rồi mới thêm vào album.', 0xF1C40F);
            if (!albumName) return noticeV2('Thiếu tên album', 'Cú pháp: `mialbum them <tên album>`.', 0xF1C40F);
            const res = musicStore.addToAlbum(uid, albumName, mq.current);
            if (!res.ok) {
                return noticeV2('Không thêm được', albumAddErrorText(res.reason, albumName), 0xF1C40F);
            }
            return noticeV2('Đã thêm vào album', `**${mq.current.title}** đã được lưu vào album **${albumName}**.`, 0x57F287);
        }
        if (sub === 'phat' || sub === 'play') {
            const album = musicStore.getAlbum(uid, albumName);
            if (!album) return noticeV2('Không tìm thấy album', `Bạn chưa có album tên **${albumName}**.`, 0xF1C40F);
            const voiceChannel = message.member.voice?.channel;
            if (!voiceChannel) return noticeV2('Bạn chưa vào kênh thoại', 'Hãy vào một kênh thoại trước khi phát album.', 0xF1C40F);
            const res = await enqueueAlbum(message.guild, voiceChannel, message.channel, album, uid);
            if (!res.ok) return reply({ content: res.error });
            return reply({ content: res.playing ? `▶ Đang phát album **${albumName}** (**${res.count}** bài). Bắt đầu: **${res.playing}**.` : `✅ Đã thêm **${res.count}** bài từ album **${albumName}** vào hàng đợi.` });
        }
        if (sub === 'xoa' || sub === 'delete') {
            const ok = musicStore.deleteAlbum(uid, albumName);
            if (!ok) return noticeV2('Không tìm thấy album', `Bạn chưa có album tên **${albumName}**.`, 0xF1C40F);
            return noticeV2('Đã xóa album', `Album **${albumName}** đã được xóa.`, 0x99AAB5);
        }
        return noticeV2('Lệnh album không hợp lệ', 'Các lệnh: `xem`, `tao`, `them`, `phat`, `xoa`.\nVí dụ: `mialbum tao Nhạc chill`', 0xF1C40F);
    }

    if (command === 'miyt' || command === 'miyeuthich' || command === 'mifav') {
        const favorites = musicStore.getFavorites(message.author.id);
        const payload = buildFavoritesPayload(favorites);
        // Cờ Ephemeral chỉ hợp lệ cho interaction; tin nhắn prefix phải bỏ đi (chỉ giữ IsComponentsV2).
        return message.reply({
            components: payload.components,
            allowedMentions: { repliedUser: false }
        }).catch(() => null);
    }

    if (command === 'misek' || command === 'miseek' || command === 'mitua') {
        const mq = musicQueues.get(message.guild.id);
        if (!mq || !mq.current) {
            return message.reply({ content: '❌ Hiện **không có bài nào** đang phát để tua.', allowedMentions: { repliedUser: false } });
        }
        if (message.member.voice?.channel?.id !== mq.voiceChannelId) {
            return message.reply({ content: '❌ Bạn cần **ở cùng kênh thoại** với bot để tua bài.', allowedMentions: { repliedUser: false } });
        }
        // Quyền tua giống các nút trên panel (DJ role / quản trị viên / người mở panel).
        if (!canControlMusic(message.guild.id, message.member, mq)) {
            return message.reply({ content: '❌ Chỉ **DJ**, quản trị viên hoặc **người mở panel** mới được tua bài.', allowedMentions: { repliedUser: false } });
        }
        const raw = message.content.slice(args[0].length).trim();
        const targetSec = parseTimeToSeconds(raw);
        if (targetSec == null) {
            return message.reply({ content: `❌ Định dạng thời gian không hợp lệ.\nVí dụ: \`${command} 90\`, \`${command} 1:30\`, \`${command} 1m30s\`.`, allowedMentions: { repliedUser: false } });
        }
        const res = await sekCurrentTrack(message.guild.id, targetSec);
        if (!res.ok) return message.reply({ content: res.error, allowedMentions: { repliedUser: false } });
        return message.reply({ content: `⏩ Đã tua tới **${formatDuration(targetSec)}**.`, allowedMentions: { repliedUser: false } });
    }

    if (command === 'mijoin' || command === 'mij') {
        if (!isMusicReady()) {
            return message.reply({ content: '❌ Bot chưa được cài đủ thư viện nghe nhạc.', allowedMentions: { repliedUser: false } });
        }
        const voiceChannel = message.member.voice?.channel;
        if (!voiceChannel) {
            return message.reply({ content: '❌ Bạn cần vào một kênh thoại trước khi dùng lệnh này.', allowedMentions: { repliedUser: false } });
        }
        const botPerms = voiceChannel.permissionsFor(message.guild.members.me);
        if (!botPerms?.has(PermissionFlagsBits.Connect) || !botPerms?.has(PermissionFlagsBits.Speak)) {
            return message.reply({ content: '❌ Bot không có quyền **Kết nối** hoặc **Nói** trong kênh thoại này.', allowedMentions: { repliedUser: false } });
        }
        const { mq, error } = await getOrCreateMusicQueue(message.guild, voiceChannel, message.channel);
        if (error) return message.reply({ content: error, allowedMentions: { repliedUser: false } });

        if (mq.emptyChannelTimeout) {
            clearTimeout(mq.emptyChannelTimeout);
            mq.emptyChannelTimeout = null;
        }

        if (mq.current) {
            const panelMsg = await message.channel.send(buildMusicPayload(mq)).catch(() => null);
            if (panelMsg) mq.nowPlayingMessage = panelMsg;
            return;
        }

        return message.reply({ content: `🔊 Bot đã tham gia kênh thoại **${voiceChannel.name}**! Sẵn sàng phát nhạc.`, allowedMentions: { repliedUser: false } });
    }

    if (command === 'minp' || command === 'minowplaying' || command === 'minhac' || command === 'micurrent') {
        const mq = musicQueues.get(message.guild.id);
        if (!mq || !mq.current) {
            return message.reply({ content: '❌ Hiện không có bài hát nào đang phát.', allowedMentions: { repliedUser: false } });
        }
        const panelMsg = await message.channel.send(buildMusicPayload(mq)).catch(() => null);
        if (panelMsg) mq.nowPlayingMessage = panelMsg;
        return;
    }

    if (command === 'mileave' || command === 'midc' || command === 'midisconnect' || command === 'miout' || command === 'mistop') {
        const mq = musicQueues.get(message.guild.id);
        const conn = voiceLib.getVoiceConnection(message.guild.id);
        if (!mq && !conn) {
            return message.reply({ content: '❌ Bot hiện không ở trong kênh thoại nào trên server.', allowedMentions: { repliedUser: false } });
        }
        const isManager = message.member.permissions?.has(PermissionFlagsBits.ManageGuild) || message.member.permissions?.has(PermissionFlagsBits.Administrator);
        const activeVoiceId = mq?.voiceChannelId || conn?.joinConfig?.channelId;
        if ((!isManager && message.member.voice?.channel?.id !== activeVoiceId) || !canControlMusic(message.guild.id, message.member, mq)) {
            return message.reply({ content: '❌ Chỉ DJ, người mở phiên nhạc trong cùng kênh thoại hoặc quản trị viên được dừng nhạc.', allowedMentions: { repliedUser: false } });
        }
        stopAndLeaveVoice(message.guild.id);
        return message.reply({ content: '👋 Đã ngắt kết nối và rời khỏi kênh thoại theo yêu cầu!', allowedMentions: { repliedUser: false } });
    }

    // ==========================================
    // 🔑 PREFIX: ANTI-RAID
    // ==========================================
    if (command === 'miantiraid') {
        if (!message.member?.permissions.has(PermissionFlagsBits.Administrator)) {
            return message.reply({ content: '❌ Bạn không có quyền Administrator để dùng lệnh này.', allowedMentions: { repliedUser: false } });
        }
        const sub = args[1]?.toLowerCase();
        if (sub === 'toggle' || sub === 'bat_tat') {
            const gConfig = getGuildConfig(message.guild.id);
            gConfig.antiRaidEnabled = !(gConfig.antiRaidEnabled !== false);
            saveConfig();
            return message.reply({ content: gConfig.antiRaidEnabled ? '✅ Đã **BẬT** hệ thống Anti-Raid cho máy chủ này!' : '⚠️ Đã **TẮT** hệ thống Anti-Raid cho máy chủ này.', allowedMentions: { repliedUser: false } });
        }
    }
    if (command === 'milockdown') {
        if (!message.member?.permissions.has(PermissionFlagsBits.Administrator)) {
            return message.reply({ content: '❌ Bạn không có quyền Administrator để dùng lệnh này.', allowedMentions: { repliedUser: false } });
        }
        const sub = args[1]?.toLowerCase();
        const enable = sub === 'on' || sub === 'bat';
        const res = await antiRaid.triggerLockdown(message.guild, enable, message.member);
        return message.reply({ content: enable ? `🔒 Đã kích hoạt Khóa Khẩn Cấp (${res.channelCount} kênh)!` : `🔓 Đã mở khóa máy chủ (${res.channelCount} kênh)!`, allowedMentions: { repliedUser: false } });
    }

    if (command === 'miplay' || command === 'mipl') {
        if (!isMusicReady()) {
            return message.reply({
                content: '❌ Bot chưa được cài đủ thư viện nghe nhạc.\nAdmin vui lòng chạy trên máy chủ bot:\n`npm install @discordjs/voice yt-dlp-exec opusscript libsodium-wrappers`\n**và** cài binary `yt-dlp` (xem https://github.com/yt-dlp/yt-dlp#installation), sau đó khởi động lại bot.',
                allowedMentions: { repliedUser: false }
            });
        }

        const voiceChannel = message.member.voice?.channel;
        if (!voiceChannel) {
            return message.reply({ content: '❌ Bạn cần vào một kênh thoại trước khi dùng lệnh này.', allowedMentions: { repliedUser: false } });
        }

        const botPerms = voiceChannel.permissionsFor(message.guild.members.me);
        if (!botPerms?.has(PermissionFlagsBits.Connect) || !botPerms?.has(PermissionFlagsBits.Speak)) {
            return message.reply({ content: '❌ Bot không có quyền **Kết nối** hoặc **Nói** trong kênh thoại này.', allowedMentions: { repliedUser: false } });
        }

        const query = message.content.slice(args[0].length).trim();
        if (!query) {
            return message.reply({
                content: `❌ Vui lòng nhập tên bài hát hoặc link YouTube/SoundCloud!\nCú pháp: \`${command} [tên bài hát / link]\`\n💡 Dùng tiền tố \`sc:\` để tìm thẳng trên SoundCloud.`,
                allowedMentions: { repliedUser: false }
            });
        }

        const statusMsg = await message.reply(buildMusicNoticePayload('Đang tìm bài hát', `Đang tìm: **${query}**...`)).catch(() => null);

        let track, request;
        try {
            request = await resolveMusicRequest(query, 'auto');
            track = request?.tracks[0]; // hỗ trợ YouTube, Spotify, SoundCloud, Bandcamp, Twitch, Vimeo, link...
        } catch (err) {
            const safe = classifyMusicSourceError(err);
            console.error('❌ [Music] Lỗi tìm kiếm (prefix):', safe.code);
            const payload = ['RATE_LIMITED', 'YOUTUBE_BOT_CHECK', 'YOUTUBE_BUSY'].includes(safe.code)
                ? buildMusicNoticePayload('Nguồn nhạc tạm bận', safe.message, 0xF1C40F)
                : err.code === 'RESTRICTED_VIDEO'
                ? buildMusicNoticePayload('Video bị giới hạn', 'Video này đang **riêng tư** hoặc **bị giới hạn độ tuổi**, bot không thể phát. Vui lòng thử link/từ khóa khác.', 0xF1C40F)
                : err.code === 'SPOTIFY_RESOLVE_FAILED'
                ? buildMusicNoticePayload('Không đọc được link Spotify', 'Không lấy được thông tin bài hát từ link Spotify này. Hãy thử dán tên bài hoặc link YouTube.', 0xF1C40F)
                : buildMusicNoticePayload('Không tìm được bài hát', 'Link có thể **bị lỗi, riêng tư hoặc bị chặn độ tuổi**. Hãy thử link hoặc từ khóa khác.', 0xE74C3C);
            if (statusMsg) statusMsg.edit(payload).catch(() => null);
            return;
        }
        if (!track) {
            if (statusMsg) statusMsg.edit(buildMusicNoticePayload('Không có kết quả', `Không tìm thấy kết quả nào phát được cho **"${query}"**.\n-# Các kết quả gần nhất có thể đều riêng tư hoặc bị giới hạn độ tuổi.`, 0xE74C3C)).catch(() => null);
            return;
        }
        for (const item of request.tracks) item.requestedBy = message.author.username;

        const { mq, error } = await getOrCreateMusicQueue(message.guild, voiceChannel, message.channel);
        if (error) {
            if (statusMsg) statusMsg.edit(buildMusicNoticePayload('Không thể phát nhạc', error, 0xE74C3C)).catch(() => null);
            return;
        }

        if (!mq.ownerId) mq.ownerId = message.author.id; // Người mở panel = người thao tác được các nút
        if (mq.queue.length + request.tracks.length > MAX_MUSIC_QUEUE) return message.reply({ content: `Hàng đợi tối đa ${MAX_MUSIC_QUEUE} bài. Hãy bớt bài trước khi thêm playlist.` });
        mq.queue.push(...request.tracks);

        if (mq.current || mq.starting) {
            if (statusMsg) statusMsg.edit(buildMusicNoticePayload('Đã thêm vào hàng đợi', `**${request.tracks.length > 1 ? `${request.title} · ${request.tracks.length} bài${request.limited ? ' (tối đa 50 bài/lượt)' : ''}` : track.title}**\n> Vị trí trong hàng đợi: **#${mq.queue.length}**`, 0x2ECC71)).catch(() => null);
            persistSession(message.guild.id); // lưu hàng đợi mới để khôi phục đúng sau restart
        } else {
            mq.starting = true;
            // Dùng CHÍNH tin trạng thái này làm tin "Đang phát" -> tránh bug "kẹt Đang tải"
            if (statusMsg) {
                statusMsg.edit(buildMusicNoticePayload('Đang tải bài hát', `**${request.tracks.length > 1 ? `${request.title} · ${request.tracks.length} bài${request.limited ? ' (tối đa 50 bài/lượt)' : ''}` : track.title}**...`)).catch(() => null);
                mq.nowPlayingMessage = statusMsg;
            }
            await playNextTrack(message.guild.id);
        }
        return;
    }

    // --- B. TÍNH NĂNG TỰ ĐỘNG CÀY XP KHI CHAT BÌNH THƯỜNG ---
    const allowedPrefixes = [
        'midaily','mid','minhiemvu','miquest','miprofile','mip','micf','micoinflip',
        'migive','mig','micash','mic','misay','mis',
        'mid6','mixucxac','mitx','mitaixiu','mig3','midoanso','mitop','mit',
        'mibc','mibaucua','mikbg','mikeobuagiay','misl','mislot',
        'mixd','mixocdia',
        'mibj','miblackjack',
        'miplay','mipl',
        'mifarm','minongtrai',
        'mituoicay','mituoi','mithuhoach','mith',
        'mibannongsan','mibns','mishop','mis',
        'mitimdo','mikho','mibuybg','mibg',
        'micaoca','mipet','mibanca',
        'midao','midaokimcuong','mimines','mimine','micaothap','mict','miaddemoji',
        // Prefix động của server
        `${serverPrefix}daily`,`${serverPrefix}d`,`${serverPrefix}nhiemvu`,`${serverPrefix}quest`,`${serverPrefix}profile`,`${serverPrefix}p`,
        `${serverPrefix}coinflip`,`${serverPrefix}cf`,`${serverPrefix}sl`,
        `${serverPrefix}give`,`${serverPrefix}cash`,`${serverPrefix}c`,
        `${serverPrefix}say`,`${serverPrefix}s`,
        `${serverPrefix}dice`,`${serverPrefix}taixiu`,`${serverPrefix}tx`,
        `${serverPrefix}guess`,`${serverPrefix}top`,`${serverPrefix}t`,
        `${serverPrefix}play`,`${serverPrefix}pl`,
        `${serverPrefix}xocdia`,`${serverPrefix}xd`,
        `${serverPrefix}farm`,`${serverPrefix}shop`,`${serverPrefix}tuoi`,`${serverPrefix}th`,
        `${serverPrefix}dao`,`${serverPrefix}daokimcuong`,`${serverPrefix}mines`,`${serverPrefix}mine`,`${serverPrefix}caothap`,`${serverPrefix}ct`,`${serverPrefix}addemoji`,
    ];
    if (!allowedPrefixes.includes(rawCommand)) {
        if (isMinigameBanned(userId)) return;
        const xpGain = Math.floor(Math.random() * 11) + 15;
        const coinGain = 5;

        // Cộng xu chat hàng ngày trước
        const user = getUserData(userId);
        user.balance += coinGain;

        // Gọi addXp xử lý thăng cấp, cộng xu thăng cấp và lưu DB nguyên tử
        const xpResult = addXp(userId, xpGain);

        if (xpResult.leveledUp) {
            const levelUpContainer = new ContainerBuilder()
                .setAccentColor(0xF1C40F)
                .addTextDisplayComponents(
                    new TextDisplayBuilder().setContent(
                        `# 🎉 THĂNG CẤP!\n` +
                        `> Chúc mừng ${message.author} đã đạt **Level ${xpResult.newLevel}**!\n` +
                        `- 💰 Thưởng nóng: **+${xpResult.levelBonus.toLocaleString()} xu**`
                    )
                );
            message.reply({
                components: [levelUpContainer], flags: MessageFlags.IsComponentsV2,
                allowedMentions: { repliedUser: false }
            }).catch(() => null);
        }
    }
});

// -----------------------------------------------------------------
// 🖥️ GỘP CHUNG SỰ KIỆN XỬ LÝ INTERACTION (SLASH, BUTTON, MODAL)
// -----------------------------------------------------------------
client.on('interactionCreate', async interaction => {
  try {
    const { guild, user, member, channel, customId } = interaction;
    if (!guild) {
        // Lệnh đăng ký global vẫn gọi được trong DM — phải trả lời, nếu không
        // Discord báo "Ứng dụng không phản hồi" sau 3 giây
        if (interaction.isRepliable()) {
            await interaction.reply({ content: '❌ Các lệnh của Mimi chỉ dùng được trong server nhé!', flags: MessageFlags.Ephemeral }).catch(() => null);
        }
        return;
    }
    const gConfig = getGuildConfig(guild.id);

    // Kiểm tra lại ở mọi nút/form, kể cả các bảng được mở trước lần cập nhật.
    if (customId?.startsWith('cfs:')) return confessionService.handle(interaction);
    if (customId?.startsWith('bc_') && !isBotOwner(user.id)) {
        return interaction.reply({ content: '🚫 Chỉ chủ sở hữu bot được quản lý thông báo liên server.', flags: MessageFlags.Ephemeral });
    }

    // 🔍 Xử lý Autocomplete cho Slash Command (Gợi ý emoji server trong reactionrole-add & reactionrole-remove)
    if (interaction.isAutocomplete()) {
        const { commandName } = interaction;
        if (commandName === 'reactionrole-add' || commandName === 'reactionrole-remove') {
            const focusedOption = interaction.options.getFocused(true);
            if (focusedOption.name === 'emoji') {
                if (!guild) return interaction.respond([]).catch(() => null);
                const msgId = interaction.options.getString('id_tin_nhắn');
                const panelData = (msgId && gConfig.reactionRoles) ? gConfig.reactionRoles[msgId.trim()] : null;

                // Nếu là lệnh gỡ và đã có id_tin_nhắn, ưu tiên gợi ý các emoji đang gắn trên bảng đó
                if (commandName === 'reactionrole-remove' && panelData && panelData.roles) {
                    const query = (focusedOption.value || '').toLowerCase();
                    const choices = Object.entries(panelData.roles)
                        .filter(([k, v]) => !query || (v.display && v.display.toLowerCase().includes(query)) || k.toLowerCase().includes(query))
                        .slice(0, 25)
                        .map(([k, v]) => ({
                            name: `${v.display || k} (Đang gắn vai trò)`,
                            value: v.display || k
                        }));
                    if (choices.length > 0) return interaction.respond(choices).catch(() => null);
                }

                if (guild.emojis.cache.size === 0) await guild.emojis.fetch().catch(() => null);
                const query = (focusedOption.value || '').toLowerCase().replace(/^:/, '').replace(/:$/, '');
                const choices = [...guild.emojis.cache.values()]
                    .filter(e => !query || e.name.toLowerCase().includes(query))
                    .slice(0, 25)
                    .map(e => ({
                        name: `:${e.name}: (${e.animated ? 'GIF' : 'Tĩnh'})`,
                        value: `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>`
                    }));
                return interaction.respond(choices).catch(() => null);
            }
        }
        return;
    }

    // 🎵 MIMI BOT 100% MIỄN PHÍ TRỌN ĐỜI - KHÔNG GIỚI HẠN SLASH COMMANDS

    // Debounce / Cooldown cho Button, Select Menu, Modal Submit để tránh spam click và crash
    if (interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit()) {
        const cooldownKey = `${interaction.user.id}:${interaction.customId || 'interaction'}`;
        if (buttonCooldowns.has(cooldownKey)) {
            return interaction.reply({ content: '⏳ Thao tác quá nhanh! Vui lòng thử lại sau giây lát.', flags: MessageFlags.Ephemeral }).catch(() => null);
        }
        buttonCooldowns.set(cooldownKey, true);
        setTimeout(() => buttonCooldowns.delete(cooldownKey), 1200); // 1.2s cooldown
    }

    if (interaction.isStringSelectMenu() && customId?.startsWith('rr_preset:')) {
        return handlePresetSelect(interaction, { settings: gConfig });
    }

    // ==========================================
    // 📋 XỬ LÝ PHÂN TRANG & BỘ LỌC KỶ LUẬT (/kyluat)
    // ==========================================
    if (customId && customId.startsWith('kyluat_')) {
        const parts = customId.split('_'); // ['kyluat', action, targetUserId, page, cmdUserId, filterType]
        const action = parts[1];
        const targetUserId = parts[2];
        const page = parseInt(parts[3], 10);
        const cmdUserId = parts[4];
        let filterType = parts[5] || 'all';

        if (user.id !== cmdUserId) {
            return interaction.reply({ content: '❌ Bạn không thể tương tác với bảng của người khác!', flags: MessageFlags.Ephemeral });
        }

        const targetUser = await client.users.fetch(targetUserId).catch(() => null);
        if (!targetUser) {
            return interaction.reply({ content: '❌ Không tìm thấy thông tin người dùng này.', flags: MessageFlags.Ephemeral });
        }

        let newPage = page;
        if (action === 'prev') newPage--;
        if (action === 'next') newPage++;
        if (action === 'filter') {
            filterType = interaction.values[0];
            newPage = 1; // Reset to page 1 on filter change
        }

        const pageData = buildDisciplinePage(targetUser, gConfig, newPage, cmdUserId, filterType);
        return interaction.update(embedToV2Payload(pageData.embeds[0], { components: pageData.components })).catch(() => null);
    }

    // ==========================================
    // KHỐI 1: XỬ LÝ LỆNH SLASH COMMANDS (/)
    // ==========================================
    if (interaction.isChatInputCommand()) {
        const { commandName, options } = interaction;
        if (commandName === 'nhiemvu') {
            const quest = ensureDailyQuest(user.id);
            if (options.getString('hanh_dong') === 'nhan') {
                const result = claimDailyQuest(user.id, guild.id);
                if (!result.ok) return interaction.reply({ content: `❌ ${result.message}\n\n${dailyQuestText(result.quest)}`, flags: MessageFlags.Ephemeral });
                return interaction.reply({ content: `🎉 Bạn đã nhận **+${result.reward.toLocaleString()} xu** từ nhiệm vụ hôm nay!\n\n${dailyQuestText(result.quest)}`, flags: MessageFlags.Ephemeral });
            }
            return interaction.reply({ content: dailyQuestText(quest) + '\n\nKhi hoàn thành, dùng `/nhiemvu hanh_dong:Nhận thưởng`.', flags: MessageFlags.Ephemeral });
        }
        if (commandName.startsWith('reactionrole-') && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageRoles)) {
            return interaction.reply({ content: 'Bạn cần quyền Quản lý vai trò.', flags: MessageFlags.Ephemeral });
        }

        // ==========================================
        // 🛡️ MIDDLEWARE / GUARD CHO CÁC LỆNH GIỚI HẠN
        // ==========================================
        const RESTRICTED_COMMANDS = {
            'resetgame': { ownerOnly: true, supportGuildOnly: true },
            'resetbot': { ownerOnly: true, supportGuildOnly: true },
            'serverlist': { ownerOnly: true },
            'broadcast': { ownerOnly: true },
            'resetbalance': { ownerOnly: true },
            'banminigame': { ownerOnly: true },
            'unbanminigame': { ownerOnly: true }
        };

        const guard = RESTRICTED_COMMANDS[commandName];
        if (guard) {
            const allowedOwners = [OWNER_ID];
            const isOwner = allowedOwners.includes(interaction.user.id) ||
                            (client.application?.owner && (
                                client.application.owner.id === interaction.user.id ||
                                client.application.owner.members?.has?.(interaction.user.id)
                            ));
            const isAdmin = interaction.member?.permissions?.has(PermissionFlagsBits.Administrator) ||
                            interaction.member?.permissions?.has(PermissionFlagsBits.ManageGuild);
            const isSupportGuild = interaction.guild.id === HOME_GUILD_ID;

            if (guard.ownerOnly && !isOwner) {
                return interaction.reply({ content: '🚫 Lệnh này chỉ dành riêng cho Owner của bot.', flags: MessageFlags.Ephemeral });
            }
            if (guard.ownerOrAdmin && !isOwner && !isAdmin) {
                return interaction.reply({ content: '🚫 Bạn cần có quyền Quản trị viên (Administrator) hoặc là Owner của bot để dùng lệnh này.', flags: MessageFlags.Ephemeral });
            }
            if (guard.supportGuildOnly && !isSupportGuild) {
                return interaction.reply({ content: '🚫 Lệnh này chỉ hoạt động tại server chính.', flags: MessageFlags.Ephemeral });
            }
        }

        // ==========================================
        // 📬 LỆNH /setupfeedback — Thiết lập kênh góp ý (tách biệt /setup)
        // ==========================================
        if (commandName === 'setupfeedback') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const state = options.getString('trạng_thái');

            if (state === 'off') {
                if (!gConfig.isFeedbackSetup) return interaction.editReply({ content: 'ℹ️ Hệ thống góp ý chưa được bật.' });
                gConfig.isFeedbackSetup = false; saveConfig();
                return interaction.editReply({ content: '🔌 Đã **TẮT** hệ thống góp ý.\n(Kênh vẫn còn, dùng `/setupfeedback Bật` để kết nối lại.)' });
            }

            // Tạo hoặc dùng lại kênh góp ý
            let feedbackChan = gConfig.feedbackChannelId ? guild.channels.cache.get(gConfig.feedbackChannelId) : null;
            if (!feedbackChan) {
                feedbackChan = await guild.channels.create({
                    name: '📬-góp-ý',
                    type: ChannelType.GuildText,
                    topic: 'Kênh nhận góp ý từ thành viên — Dùng lệnh /gopy để gửi góp ý.',
                    permissionOverwrites: [
                        { id: guild.id, deny: [PermissionFlagsBits.SendMessages], allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] },
                        { id: client.user.id, allow: [PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks] }
                    ]
                }).catch(() => null);
                if (!feedbackChan) return interaction.editReply({ content: '❌ Không thể tạo kênh góp ý (kiểm tra quyền Bot).' });
            } else {
                // Cập nhật lại quyền kênh cũ phòng ai đổi
                await feedbackChan.permissionOverwrites.set([
                    { id: guild.id, deny: [PermissionFlagsBits.SendMessages], allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] },
                    { id: client.user.id, allow: [PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks] }
                ]).catch(() => null);
            }

            gConfig.feedbackChannelId = feedbackChan.id;
            gConfig.isFeedbackSetup = true;
            saveConfig();

            const infoEmbed = new EmbedBuilder()
                .setColor('#3498DB')
                .setTitle('📬 KÊNH GÓP Ý')
                .setDescription(
                    'Bạn muốn đóng góp ý kiến cho server?\n\n' +
                    '• Dùng `/gopy` và chọn **Góp ý công khai** (hiển thị tên bạn)\n' +
                    '• Hoặc chọn **Góp ý ẩn danh** để ẩn danh tính\n\n' +
                    '> Mọi góp ý đều được ban quản trị đọc và xem xét.'
                )
                .setTimestamp();

            await clearBotMessages(feedbackChan);
            await feedbackChan.send(embedToV2Payload(infoEmbed));

            return interaction.editReply({ content: `✅ Đã **BẬT** hệ thống góp ý tại ${feedbackChan}!` });
        }

        // ==========================================
        // 🔊 LỆNH /setupdoctin — Thiết lập kênh đọc tin nhắn TTS (tách biệt /setup)
        // ==========================================
        if (commandName === 'setupdoctin') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const state = options.getString('trạng_thái');

            if (state === 'off') {
                if (!gConfig.isTtsSetup) return interaction.editReply({ content: 'ℹ️ Hệ thống đọc tin nhắn chưa được bật.' });
                gConfig.isTtsSetup = false; saveConfig();
                // Ngắt kết nối TTS đang chạy (nếu có) ở server này
                const tq = ttsQueues.get(guild.id);
                if (tq) { try { tq.connection.destroy(); } catch {} ttsQueues.delete(guild.id); }
                return interaction.editReply({ content: '🔌 Đã **TẮT** hệ thống đọc tin nhắn.\n(Kênh vẫn còn, dùng `/setupdoctin Bật` để kết nối lại.)' });
            }

            if (!isTtsReady()) {
                return interaction.editReply({ content: '❌ Bot chưa được cài đủ thư viện đọc tin nhắn.\nAdmin vui lòng chạy trên máy chủ bot:\n`npm install @discordjs/voice google-tts-api ffmpeg-static libsodium-wrappers`\nsau đó khởi động lại bot.' });
            }

            // Tạo hoặc dùng lại kênh đọc tin nhắn (ai cũng nhắn được)
            let ttsChan = gConfig.ttsChannelId ? guild.channels.cache.get(gConfig.ttsChannelId) : null;
            if (!ttsChan) {
                ttsChan = await guild.channels.create({
                    name: '🔊-đọc-tin-nhắn',
                    type: ChannelType.GuildText,
                    topic: 'Vào kênh thoại rồi nhắn vào đây, bot sẽ đọc tin nhắn của bạn thành giọng nói.',
                    permissionOverwrites: [
                        { id: guild.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] },
                        { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AddReactions] }
                    ]
                }).catch(() => null);
                if (!ttsChan) return interaction.editReply({ content: '❌ Không thể tạo kênh đọc tin nhắn (kiểm tra quyền Bot).' });
            }

            gConfig.ttsChannelId = ttsChan.id;
            gConfig.isTtsSetup = true;
            saveConfig();

            const infoEmbed = new EmbedBuilder()
                .setColor('#3498DB')
                .setTitle('🔊 KÊNH ĐỌC TIN NHẮN (TTS)')
                .setDescription(
                    'Bot sẽ **đọc to** tin nhắn của bạn trong kênh thoại!\n\n' +
                    '**Cách dùng:**\n' +
                    '1️⃣ Vào một kênh thoại bất kỳ\n' +
                    `2️⃣ Nhắn nội dung cần đọc vào kênh ${ttsChan}\n` +
                    '3️⃣ Bot tự vào kênh thoại của bạn và đọc lên\n\n' +
                    '> • Tối đa **500 ký tự** mỗi tin.\n' +
                    '> • Nếu bot đang **phát nhạc**, tin sẽ được bỏ qua (nhạc ưu tiên).\n' +
                    '> • Bot tự rời kênh sau 2 phút không có tin mới.'
                )
                .setTimestamp();

            await clearBotMessages(ttsChan).catch(() => null);
            await ttsChan.send(embedToV2Payload(infoEmbed)).catch(() => null);

            return interaction.editReply({ content: `✅ Đã **BẬT** hệ thống đọc tin nhắn tại ${ttsChan}!` });
        }

        // ==========================================
        // 📝 LỆNH /gopy — Gửi góp ý về kênh góp ý
        // ==========================================
        if (commandName === 'gopy') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            if (!gConfig.isFeedbackSetup || !gConfig.feedbackChannelId) {
                return interaction.editReply({ content: '❌ Server chưa thiết lập kênh góp ý. Hãy nhờ Admin dùng `/setupfeedback`.' });
            }

            const feedbackChan = guild.channels.cache.get(gConfig.feedbackChannelId);
            if (!feedbackChan) {
                return interaction.editReply({ content: '❌ Không tìm thấy kênh góp ý (có thể đã bị xóa). Nhờ Admin chạy lại `/setupfeedback`.' });
            }

            const loai = options.getString('loại');
            const noiDung = options.getString('nội_dung');
            const isAnon = loai === 'anonymous';

            const embed = new EmbedBuilder()
                .setColor(isAnon ? '#95A5A6' : '#3498DB')
                .setTitle(isAnon ? '🔒 Góp Ý Ẩn Danh' : '📢 Góp Ý Công Khai')
                .setDescription(noiDung)
                .setFooter({ text: isAnon ? 'Người gửi: Ẩn danh' : `Người gửi: ${interaction.user.tag}` })
                .setTimestamp();

            if (!isAnon) embed.setThumbnail(interaction.user.displayAvatarURL({ dynamic: true }));

            await feedbackChan.send(embedToV2Payload(embed, { mimiUi: { kind: 'feedback', preserveDescription: true } }));

            const typeLabel = isAnon ? 'ẩn danh' : 'công khai';
            return interaction.editReply({ content: `✅ **Đã gửi góp ý ${typeLabel} thành công!**\nBan quản trị sẽ đọc và xem xét góp ý của bạn.` });
        }

        // ==========================================
        // 🔧 LỆNH /setprefix — Thay đổi tiền tố prefix cho server
        // ==========================================
        // ==========================================
        // 🔗 LỆNH /invite — Tạo link mời vĩnh viễn
        // ==========================================
        if (commandName === 'invite') {
            // Ưu tiên kênh chính, fallback về kênh đầu tiên có quyền tạo invite
            const targetChan = guild.channels.cache.find(c =>
                c.type === ChannelType.GuildText &&
                c.permissionsFor(guild.members.me).has(PermissionFlagsBits.CreateInstantInvite)
            );

            if (!targetChan) return interaction.reply({ content: '❌ Bot không có quyền tạo invite trong bất kỳ kênh nào.', flags: MessageFlags.Ephemeral });

            const invite = await targetChan.createInvite({ maxAge: 0, maxUses: 0, unique: false }).catch(() => null);
            if (!invite) return interaction.reply({ content: '❌ Không thể tạo link mời (kiểm tra quyền **Create Instant Invite** của Bot).', flags: MessageFlags.Ephemeral });

            const embed = new EmbedBuilder()
                .setColor('#57F287')
                .setTitle(`🔗 Link mời vĩnh viễn — ${guild.name}`)
                .setThumbnail(guild.iconURL({ dynamic: true }) || null)
                .setDescription(`**Link:** https://discord.gg/${invite.code}\n\n• ♾️ Không giới hạn thời gian\n• ♾️ Không giới hạn lượt dùng`)
                .setTimestamp();

            return interaction.reply(embedToV2Payload(embed));
        }

        // ==========================================
        // 🎉 LỆNH /setupgiveaway — Tạo phòng giveaway
        // ==========================================
        if (commandName === 'setupgiveaway') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const state = options.getString('trạng_thái');

            if (state === 'off') {
                if (!gConfig.isGiveawaySetup) return interaction.editReply({ content: 'ℹ️ Hệ thống giveaway chưa được bật.' });
                gConfig.isGiveawaySetup = false; saveConfig();
                return interaction.editReply({ content: '🔌 Đã **TẮT** hệ thống giveaway.\n(Kênh vẫn giữ nguyên, dùng `/setupgiveaway Bật` để kết nối lại.)' });
            }

            let giveChan = gConfig.giveawayChannelId ? guild.channels.cache.get(gConfig.giveawayChannelId) : null;
            if (!giveChan) {
                giveChan = await guild.channels.create({
                    name: '🎉-giveaway',
                    type: ChannelType.GuildText,
                    topic: 'Kênh Giveaway — Xem và tham gia các sự kiện tặng quà tại đây!',
                    permissionOverwrites: [
                        { id: guild.id, deny: [PermissionFlagsBits.SendMessages], allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] },
                        { id: client.user.id, allow: [PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks] }
                    ]
                }).catch(() => null);
                if (!giveChan) return interaction.editReply({ content: '❌ Không thể tạo kênh giveaway (kiểm tra quyền Bot).' });
            } else {
                await giveChan.permissionOverwrites.set([
                    { id: guild.id, deny: [PermissionFlagsBits.SendMessages], allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] },
                    { id: client.user.id, allow: [PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks] }
                ]).catch(() => null);
            }

            gConfig.giveawayChannelId = giveChan.id;
            gConfig.isGiveawaySetup = true;
            if (!gConfig.giveaways) gConfig.giveaways = {};
            saveConfig();

            const infoEmbed = new EmbedBuilder()
                .setColor('#F1C40F')
                .setTitle('🎉 KÊNH GIVEAWAY')
                .setDescription('Theo dõi kênh này để không bỏ lỡ các sự kiện tặng quà!\n\nAdmin sẽ tạo giveaway bằng lệnh `/giveawaycreate`.')
                .setTimestamp();

            await clearBotMessages(giveChan);
            await giveChan.send(embedToV2Payload(infoEmbed));

            return interaction.editReply({ content: `✅ Đã **BẬT** hệ thống giveaway tại ${giveChan}!` });
        }

        // ==========================================
        // 🔊 LỆNH /setupvoiceroom — Hệ thống Voice Room tự động
        // ==========================================
        if (commandName === 'setupvoiceroom') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const state = options.getString('trạng_thái');

            if (state === 'off') {
                if (!gConfig.isVoiceRoomSetup) return interaction.editReply({ content: 'ℹ️ Hệ thống Voice Room chưa được bật.' });
                gConfig.isVoiceRoomSetup = false; saveConfig();
                return interaction.editReply({ content: '🔌 Đã **TẮT** hệ thống Voice Room.\n(Kênh vẫn giữ nguyên, dùng `/setupvoiceroom Bật` để bật lại. Vào kênh kích hoạt sẽ không còn tự tạo phòng mới cho tới khi bật lại; các phòng riêng cũ vẫn tự dọn khi trống.)' });
            }

            let vrCategory = gConfig.voiceRoomCategoryId ? guild.channels.cache.get(gConfig.voiceRoomCategoryId) : null;
            if (!vrCategory) {
                vrCategory = await guild.channels.create({ name: '🔊 VOICE ROOM', type: ChannelType.GuildCategory }).catch(() => null);
                if (!vrCategory) return interaction.editReply({ content: '❌ Không thể tạo danh mục Voice Room (kiểm tra quyền Bot).' });
            }
            gConfig.voiceRoomCategoryId = vrCategory.id;

            let triggerChan = gConfig.voiceRoomTriggerId ? guild.channels.cache.get(gConfig.voiceRoomTriggerId) : null;
            if (!triggerChan) {
                triggerChan = await guild.channels.create({
                    name: '➕ Tạo Phòng Voice',
                    type: ChannelType.GuildVoice,
                    parent: vrCategory.id
                }).catch(() => null);
                if (!triggerChan) return interaction.editReply({ content: '❌ Không thể tạo kênh thoại kích hoạt (kiểm tra quyền Bot).' });
            } else if (triggerChan.parentId !== vrCategory.id) {
                await triggerChan.setParent(vrCategory.id).catch(() => null);
            }
            gConfig.voiceRoomTriggerId = triggerChan.id;

            let controlChan = gConfig.voiceRoomControlChannelId ? guild.channels.cache.get(gConfig.voiceRoomControlChannelId) : null;
            const controlPerms = [
                { id: guild.id, deny: [PermissionFlagsBits.SendMessages], allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] },
                { id: client.user.id, allow: [PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks] }
            ];
            if (!controlChan) {
                controlChan = await guild.channels.create({
                    name: '🔧-quản-lý-voice',
                    type: ChannelType.GuildText,
                    parent: vrCategory.id,
                    topic: 'Bấm nút bên dưới để quản lý phòng Voice riêng của bạn.',
                    permissionOverwrites: controlPerms
                }).catch(() => null);
                if (!controlChan) return interaction.editReply({ content: '❌ Không thể tạo kênh điều khiển (kiểm tra quyền Bot).' });
            } else {
                if (controlChan.parentId !== vrCategory.id) await controlChan.setParent(vrCategory.id).catch(() => null);
                await controlChan.permissionOverwrites.set(controlPerms).catch(() => null);
            }
            gConfig.voiceRoomControlChannelId = controlChan.id;
            gConfig.isVoiceRoomSetup = true;
            if (!gConfig.voiceRooms) gConfig.voiceRooms = {};
            saveConfig();

            await clearBotMessages(controlChan);
            await controlChan.send(buildStandardSetupPanel('voice', { triggerChannelId: triggerChan.id }));

            return interaction.editReply({ content: `✅ Đã **BẬT** hệ thống Voice Room!\n• Vào thoại: ${triggerChan}\n• Điều khiển: ${controlChan}` });
        }

        // ==========================================
        // 🎁 LỆNH /giveawaycreate — Tạo giveaway mới
        // ==========================================
        if (commandName === 'giveawaycreate') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            if (!gConfig.isGiveawaySetup || !gConfig.giveawayChannelId) {
                return interaction.editReply({ content: '❌ Chưa thiết lập kênh giveaway. Dùng `/setupgiveaway Bật` trước.' });
            }

            const giveChan = guild.channels.cache.get(gConfig.giveawayChannelId);
            if (!giveChan) return interaction.editReply({ content: '❌ Không tìm thấy kênh giveaway (có thể đã bị xóa).' });

            const title = options.getString('tiêu_đề');
            const prize = options.getString('phần_thưởng');
            const duration = options.getInteger('thời_gian');
            const unit = options.getString('đơn_vị');
            const winners = options.getInteger('số_người_thắng') || 1;
            const roleTag = options.getRole('vai_trò_tag');

            const unitMs = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 };
            const unitLabel = { minutes: 'phút', hours: 'giờ', days: 'ngày' };
            const endTime = Date.now() + duration * unitMs[unit];

            const gData = {
                title, prize, winners,
                endTime,
                createdBy: interaction.user.username,
                participants: [],
                ended: false
            };

            // Tính thời gian còn lại ban đầu
            const totalSec = duration * (unitMs[unit] / 1000);
            const d = Math.floor(totalSec / 86400);
            const h = Math.floor((totalSec % 86400) / 3600);
            const m = Math.floor((totalSec % 3600) / 60);
            const s = Math.floor(totalSec % 60);
            const initTimeLeft = [d && `${d} ngày`, h && `${h} giờ`, m && `${m} phút`, s && `${s} giây`].filter(Boolean).join(' ');

            const initEmbed = new EmbedBuilder()
                .setColor('#F1C40F')
                .setTitle(`🎉 ${title}`)
                .setDescription(
                    `**🎁 Phần thưởng:** ${prize}\n` +
                    `**👥 Số người thắng:** ${winners}\n` +
                    `**📅 Kết thúc lúc:** ${formatTimeVN(endTime)}\n\n` +
                    `⏳ **Thời gian còn lại:** \`${initTimeLeft}\`\n👥 **Đang tham dự:** 0 người`
                )
                .setFooter({ text: `Bấm 🎉 Tham Gia để tham dự! • Tạo bởi ${interaction.user.username}` })
                .setTimestamp();

            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('giveaway_join_PLACEHOLDER').setLabel('🎉 Tham Gia (0)').setStyle(ButtonStyle.Success),
                new ButtonBuilder().setCustomId('giveaway_end_PLACEHOLDER').setLabel('⏹️ End sớm').setStyle(ButtonStyle.Danger),
                new ButtonBuilder().setLabel('🌐 Máy Chủ Hỗ Trợ').setStyle(ButtonStyle.Link).setURL('https://discord.gg/gBUHY3qph2')
            );

            const sent = await giveChan.send({ embeds: [initEmbed], components: [row] }).catch(() => null);
            if (!sent) return interaction.editReply({ content: '❌ Bot không thể gửi vào kênh giveaway.' });

            // Cập nhật customId nút với msgId thực
            const realRow = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`giveaway_join_${sent.id}`).setLabel('🎉 Tham Gia (0)').setStyle(ButtonStyle.Success),
                new ButtonBuilder().setCustomId(`giveaway_end_${sent.id}`).setLabel('⏹️ End sớm').setStyle(ButtonStyle.Danger),
                new ButtonBuilder().setLabel('🌐 Máy Chủ Hỗ Trợ').setStyle(ButtonStyle.Link).setURL('https://discord.gg/gBUHY3qph2')
            );
            await sent.edit({ components: [realRow] }).catch(() => null);

            // Lưu vào config
            if (!gConfig.giveaways) gConfig.giveaways = {};
            gConfig.giveaways[sent.id] = gData;
            saveConfig();

            // Timer cập nhật đếm ngược mỗi 30 giây
            const intervalId = setInterval(async () => {
                const g = gConfig.giveaways?.[sent.id];
                if (!g || g.ended) { clearInterval(intervalId); giveawayTimers.delete(sent.id); return; }

                if (Date.now() >= g.endTime) {
                    clearInterval(intervalId);
                    giveawayTimers.delete(sent.id);
                    g.ended = true;
                    saveConfig();
                    await updateGiveawayEmbed(giveChan, sent.id, g, true);

                    // Chọn người thắng ngẫu nhiên
                    const parts = g.participants || [];
                    if (parts.length === 0) {
                        await giveChan.send({ content: `🎉 **Giveaway "${g.title}" đã kết thúc!**\n😔 Không có ai tham gia.` }).catch(() => null);
                    } else {
                        const shuffled = [...parts].sort(() => Math.random() - 0.5);
                        const winnerIds = shuffled.slice(0, Math.min(g.winners, parts.length));
                        const winnerMentions = winnerIds.map(id => `<@${id}>`).join(', ');
                        await giveChan.send({ content: `🎉 **Giveaway "${g.title}" đã kết thúc!**\n🏆 Người thắng: ${winnerMentions}\n🎁 Phần thưởng: **${g.prize}**\n\nChúc mừng! 🎊`, allowedMentions: { parse: [], users: winnerIds } }).catch(() => null);
                    }
                } else {
                    await updateGiveawayEmbed(giveChan, sent.id, g, false);
                }
            }, 30_000);

            giveawayTimers.set(sent.id, intervalId);

            return interaction.editReply({ content: `✅ Đã tạo Giveaway **"${title}"** trong ${giveChan}!\n⏱️ Kết thúc sau **${duration} ${unitLabel[unit]}** (lúc ${formatTimeVN(endTime)})` });
        }

        // ==========================================
        // 🎰 LỆNH /resetgame — Chỉ Owner, chỉ tại server hỗ trợ
        // ==========================================
        if (commandName === 'resetgame') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            blackjackGames.clear();
            return interaction.editReply({ content: '✅ Đã reset toàn bộ trạng thái trò chơi (Blackjack) thành công!' });
        }

        // ==========================================
        // 🔄 LỆNH /resetbot — Chỉ Owner, chỉ tại server cố định
        // ==========================================
        if (commandName === 'resetbot') {
            // Chỉ OWNER mới dùng được
            if (interaction.user.id !== OWNER_ID) {
                return interaction.reply({ content: '🚫 Lệnh này chỉ dành riêng cho Owner của bot.', flags: MessageFlags.Ephemeral });
            }

            // Chỉ chạy được tại HOME_GUILD (server có link hỗ trợ cố định)
            if (guild.id !== HOME_GUILD_ID) {
                return interaction.reply({ content: `🚫 Lệnh này chỉ có thể dùng tại server hỗ trợ cố định.\n🔗 ${SUPPORT_LINK}`, flags: MessageFlags.Ephemeral });
            }

            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            const report = [];
            let totalConfigFixed = 0;  // Số server được bổ sung field config còn thiếu
            let totalIdFixed    = 0;   // Số kênh được cập nhật lại ID từ tên
            let totalMissingWarn = 0;  // Số server nhắc thiếu kênh
            let totalRoleWarn   = 0;   // Số server bị vô hiệu hóa xác thực do mất vai trò
            let totalRemoved    = 0;   // Số server bị xóa khỏi config vì bot đã bị kick/rời

            // ─────────────────────────────────────────────────────────
            // BƯỚC 1: Đồng bộ — đảm bảo MỌI server bot đang tham gia
            //         đều có entry trong config.guilds (sync mới vào)
            // ─────────────────────────────────────────────────────────
            for (const g of client.guilds.cache.values()) {
                if (!config.guilds[g.id]) {
                    getGuildConfig(g.id); // Tự tạo entry mặc định + saveConfig bên trong
                    report.push(`🆕 \`${g.name}\` (\`${g.id}\`) — Khởi tạo config mới (bot đã vào nhưng chưa có entry)`);
                    totalConfigFixed++;
                }
            }

            // ─────────────────────────────────────────────────────────
            // BƯỚC 2: Quét từng server trong config
            // ─────────────────────────────────────────────────────────

            // Mapping tên kênh cố định của bot -> field config tương ứng
            // Dùng để tự phục hồi ID khi kênh bị xóa-tạo lại hoặc ID bị lệch
            const CHANNEL_NAME_MAP = [
                // [ tên kênh (lowercase, khớp includes), field config, loại kênh ]
                { name: 'welcome',           field: 'welcomeChannelId',          type: ChannelType.GuildText },
                { name: 'hỗ-trợ-ticket',     field: 'ticketControlChannelId',    type: ChannelType.GuildText },
                { name: 'lưu-trữ-ticket',    field: 'ticketArchiveChannelId',    type: ChannelType.GuildText },
                { name: 'chấm-công',         field: 'attendanceChannelId',       type: ChannelType.GuildText, exclude: ['lịch-sử', 'báo-cáo'] },
                { name: 'lịch-sử-chấm-công', field: 'logChannelId',              type: ChannelType.GuildText },
                { name: 'báo-cáo-tuần',      field: 'weeklyReportChannelId',     type: ChannelType.GuildText },
                { name: 'xác-thực',          field: 'verifyChannelId',           type: ChannelType.GuildText },
                { name: 'feedback',          field: 'feedbackChannelId',         type: ChannelType.GuildText },
                { name: 'giveaway',          field: 'giveawayChannelId',         type: ChannelType.GuildText },
                { name: 'pick-roles',        field: 'pickRolesChannelId',        type: ChannelType.GuildText },
                { name: 'voice room',        field: 'voiceRoomCategoryId',       type: ChannelType.GuildCategory },
                { name: 'tạo phòng voice',   field: 'voiceRoomTriggerId',        type: ChannelType.GuildVoice },
                { name: 'quản-lý-voice',     field: 'voiceRoomControlChannelId', type: ChannelType.GuildText },
                { name: 'nhật-ký-quản-trị',  field: 'modLogChannelId',           type: ChannelType.GuildText },
            ];

            // Field config mặc định cần đảm bảo tồn tại trên mọi server
            const CONFIG_DEFAULTS = {
                verifyDailyMode: false,
                verifyDailyMembers: {},
                reactionRoles: {},
                feedbackChannelId: '',
                isFeedbackSetup: false,
                prefix: 'mi',
                giveawayChannelId: '',
                isGiveawaySetup: false,
                giveaways: {},
                pickRolesChannelId: ''
            };


            for (const guildId in config.guilds) {
                const gCfg = config.guilds[guildId];
                const targetGuild = client.guilds.cache.get(guildId);

                if (!targetGuild) {
                    report.push(`Server ${guildId} chưa có trong cache; chỉ xóa sau khi REST xác nhận đã rời.`);
                    continue;
                }

                const guildReport = [];

                // ── 2a. Bổ sung field mặc định còn thiếu trong config ──
                let patched = 0;
                for (const [key, val] of Object.entries(CONFIG_DEFAULTS)) {
                    if (gCfg[key] === undefined) { gCfg[key] = val; patched++; }
                }
                if (patched > 0) {
                    totalConfigFixed++;
                    guildReport.push(`  🛠️ Bổ sung **${patched}** field config còn thiếu`);
                }

                // ── 2b. Quét kênh trùng tên → cập nhật ID cũ bị lệch ──
                for (const map of CHANNEL_NAME_MAP) {
                    const savedId = gCfg[map.field];

                    // Tìm kênh thực tế khớp tên trong server
                    const found = targetGuild.channels.cache.find(ch => {
                        if (ch.type !== map.type) return false;
                        if (!ch.name.toLowerCase().includes(map.name)) return false;
                        if (map.exclude && map.exclude.some(ex => ch.name.toLowerCase().includes(ex))) return false;
                        return true;
                    });

                    if (!found) continue; // Kênh chưa có trong server -> bỏ qua (sẽ nhắc ở bước 2c)

                    if (savedId !== found.id) {
                        gCfg[map.field] = found.id;
                        totalIdFixed++;
                        guildReport.push(`  🔄 \`${map.field}\`: \`${savedId || 'trống'}\` → \`${found.id}\` (\`#${found.name}\`)`);
                    }
                }

                // ── 2c. Nhắc server thiếu kênh quan trọng chưa được tạo ──
                const missingChannels = [];
                for (const map of CHANNEL_NAME_MAP) {
                    // Chỉ kiểm tra những kênh cốt lõi (bỏ qua optional như giveaway, feedback, pick-roles)
                    const coreFields = ['welcomeChannelId','ticketControlChannelId','ticketArchiveChannelId','attendanceChannelId','logChannelId','weeklyReportChannelId'];
                    if (!coreFields.includes(map.field)) continue;

                    const id = gCfg[map.field];
                    const exists = id && targetGuild.channels.cache.has(id);
                    const foundByName = targetGuild.channels.cache.find(ch => {
                        if (ch.type !== map.type) return false;
                        if (!ch.name.toLowerCase().includes(map.name)) return false;
                        if (map.exclude && map.exclude.some(ex => ch.name.toLowerCase().includes(ex))) return false;
                        return true;
                    });
                    if (!exists && !foundByName) missingChannels.push(`\`#${map.name}\``);
                }

                if (missingChannels.length > 0) {
                    totalMissingWarn++;
                    guildReport.push(`  ⚠️ Thiếu kênh: ${missingChannels.join(', ')} — nhắc admin dùng \`/setup\``);

                    // Gửi nhắc nhở trực tiếp vào server đó
                    const topRoles = targetGuild.roles.cache
                        .filter(r => !r.managed && r.id !== targetGuild.id)
                        .sort((a, b) => b.position - a.position)
                        .first(3);
                    const mentions = topRoles.map(r => `<@&${r.id}>`).join(' ');
                    const sysChannel = await notificationChannel(targetGuild, gCfg);
                    if (sysChannel) {
                        await sysChannel.send({
                            content: `${mentions}\n⚠️ **Server đang thiếu các kênh: ${missingChannels.join(', ')}**\nAdmin vui lòng dùng lệnh \`/setup\` để tạo lại các kênh còn thiếu.`
                        }).catch(() => null);
                    }
                }

                // ── 2d. Kiểm tra vai trò xác thực còn tồn tại không (trước khi cập nhật lại config) ──
                if (gCfg.isVerifySetup) {
                    let unverifiedRole = gCfg.unverifiedRoleId ? targetGuild.roles.cache.get(gCfg.unverifiedRoleId) : null;
                    let verifiedRole = gCfg.verifiedRoleId ? targetGuild.roles.cache.get(gCfg.verifiedRoleId) : null;

                    // Vai trò bị lệch/mất ID (ví dụ xóa nhầm rồi tạo lại cùng tên) → thử khôi phục
                    // lại theo TÊN trước khi kết luận là mất hẳn. Nhờ vậy /setupverify sau này sẽ
                    // KHÔNG tạo vai trò mới — giữ nguyên đúng vai trò cũ và toàn bộ phân quyền kênh.
                    if (!unverifiedRole) {
                        const byName = targetGuild.roles.cache.find(r => r.name.toLowerCase().includes('chưa xác thực'));
                        if (byName) {
                            gCfg.unverifiedRoleId = byName.id; unverifiedRole = byName; totalIdFixed++;
                            guildReport.push(`  🔄 Khôi phục vai trò \`Chưa Xác Thực\` theo tên → \`${byName.id}\``);
                        }
                    }
                    if (!verifiedRole) {
                        const byName = targetGuild.roles.cache.find(r => r.name.toLowerCase().includes('đã xác thực'));
                        if (byName) {
                            gCfg.verifiedRoleId = byName.id; verifiedRole = byName; totalIdFixed++;
                            guildReport.push(`  🔄 Khôi phục vai trò \`Đã Xác Thực\` theo tên → \`${byName.id}\``);
                        }
                    }

                    const missingRoles = [];
                    if (!unverifiedRole) missingRoles.push('`Chưa Xác Thực`');
                    if (!verifiedRole) missingRoles.push('`Đã Xác Thực`');

                    if (missingRoles.length > 0) {
                        totalRoleWarn++;
                        guildReport.push(`  🛡️⚠️ Thiếu vai trò xác thực: ${missingRoles.join(', ')} — vô hiệu hóa xác thực, nhắc admin dùng \`/setup\` để tạo lại`);

                        // Vai trò đã bị xóa khỏi server (không tìm được cả theo ID lẫn theo tên)
                        // -> tắt xác thực để tránh lỗi khi bot gán vai trò không tồn tại
                        gCfg.isVerifySetup = false;
                    }
                }

                if (!gCfg.isSetupCompleted) {
                    guildReport.push(`  📋 Server chưa hoàn thành \`/setup\``);
                }

                if (guildReport.length > 0) {
                    report.push(`\n**${targetGuild.name}**`);
                    report.push(...guildReport);
                }
            }

            const guildScan = await pruneDepartedGuilds({ client, config, save: saveConfig });
            totalRemoved = guildScan.removed;

            saveConfig();

            // ─────────────────────────────────────────────────────────
            // BƯỚC 3: Gửi lại toàn bộ nút bấm (Ticket / Chấm Công / Xác Thực)
            //         cho mọi server đã hoàn thành /setup
            // ─────────────────────────────────────────────────────────
            let totalRebuilt = 0;
            for (const guildId in config.guilds) {
                const gCfg = config.guilds[guildId];
                if (!gCfg.isSetupCompleted) continue;
                const targetGuild = client.guilds.cache.get(guildId);
                if (!targetGuild) continue;

                const rebuildLog = await rebuildGuildPanels(targetGuild, gCfg);
                totalRebuilt++;
                if (rebuildLog.length > 0) {
                    report.push(`\n🔁 **[Rebuild] ${targetGuild.name}**`);
                    report.push(...rebuildLog);
                }
            }

            // ─────────────────────────────────────────────────────────
            // TỔNG KẾT
            // ─────────────────────────────────────────────────────────
            const totalGuilds   = client.guilds.cache.size;
            const totalInConfig = Object.keys(config.guilds).length;

            const summary = [
                `🔄 **Reset Bot hoàn tất!**`,
                `📊 Tổng server bot đang có mặt: **${totalGuilds}**`,
                `📂 Tổng entry trong config: **${totalInConfig}**`,
                `🛠️ Config được vá/bổ sung: **${totalConfigFixed} server**`,
                `🔄 ID kênh được cập nhật lại: **${totalIdFixed} kênh**`,
                `📢 Server được nhắc thiếu kênh: **${totalMissingWarn} server**`,
                `🛡️ Server bị vô hiệu hóa xác thực do mất vai trò: **${totalRoleWarn} server**`,
                `🗑️ Server bị xóa khỏi config (bot đã bị kick/rời): **${totalRemoved} server**`,
                `🔁 Server được gửi lại nút bấm: **${totalRebuilt} server**`,
                ``,
                report.length ? report.slice(0, 50).join('\n') : '✅ Không phát hiện vấn đề nào.',
                report.length > 50 ? `\n...và ${report.length - 50} mục khác (xem log console)` : ''
            ].join('\n');

            return interaction.editReply({ content: summary.slice(0, 2000) });
        }

        // ==========================================
        // 🌐 LỆNH /serverlist — Chỉ Owner, chỉ tại server cố định
        // Xem toàn bộ server bot đang tham gia kèm link mời
        // ==========================================
        if (commandName === 'serverlist') {
            if (interaction.user.id !== OWNER_ID) {
                return interaction.reply({ content: '🚫 Lệnh này chỉ dành riêng cho Owner của bot.', flags: MessageFlags.Ephemeral });
            }
            if (guild.id !== HOME_GUILD_ID) {
                return interaction.reply({ content: `🚫 Lệnh này chỉ có thể dùng tại server hỗ trợ cố định.\n🔗 ${SUPPORT_LINK}`, flags: MessageFlags.Ephemeral });
            }

            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            const guildsList = [...client.guilds.cache.values()].sort((a, b) => b.memberCount - a.memberCount);
            const lines = [];

            for (const g of guildsList) {
                let inviteUrl = '_Không thể tạo link mời (thiếu quyền hoặc không có kênh phù hợp)_';
                try {
                    const me = g.members.me;
                    const targetChannel = g.channels.cache.find(c =>
                        c.type === ChannelType.GuildText && me &&
                        c.permissionsFor(me)?.has(PermissionFlagsBits.CreateInstantInvite) &&
                        c.permissionsFor(me)?.has(PermissionFlagsBits.ViewChannel)
                    );
                    if (targetChannel) {
                        const invite = await targetChannel.createInvite({ maxAge: 0, maxUses: 0, unique: false, reason: `Owner (${interaction.user.tag}) xem danh sách server` });
                        inviteUrl = `https://discord.gg/${invite.code}`;
                    }
                } catch { /* Giữ nguyên thông báo "Không thể tạo link mời" */ }

                lines.push(`**${g.name}**\n🆔 \`${g.id}\` · 👥 ${g.memberCount.toLocaleString()} thành viên\n🔗 ${inviteUrl}`);
            }

            const header = `🌐 **DANH SÁCH SERVER — MIMI BOT (${guildsList.length} server)**\n\n`;
            const chunks = [];
            let current = header;
            for (const line of lines) {
                if ((current + line + '\n\n').length > 1900) {
                    chunks.push(current);
                    current = '';
                }
                current += line + '\n\n';
            }
            if (current.trim()) chunks.push(current);

            await interaction.editReply({ content: chunks[0] || 'ℹ️ Bot chưa tham gia server nào.' });
            for (let i = 1; i < chunks.length; i++) {
                await interaction.followUp({ content: chunks[i], flags: MessageFlags.Ephemeral }).catch(() => null);
            }
            return;
        }

        // ==========================================
        // 📢 LỆNH /broadcast — Chỉ Owner, chỉ tại server cố định
        // Gửi thông báo tới tất cả server bot đang tham gia
        // ==========================================
        if (commandName === 'thongbao') return handleAnnouncement(interaction);

        if (commandName === "broadcast") {
            if (!isBotOwner(interaction.user.id)) return interaction.reply({ content: '🚫 Chỉ chủ sở hữu bot được phát thông báo liên server.', flags: MessageFlags.Ephemeral });
            broadcastDrafts.set(interaction.user.id, { embeds: [], pingEveryone: false });
            return renderBroadcastBuilder(interaction, broadcastDrafts.get(interaction.user.id));
        }

        if (commandName === 'setprefix') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            const newPrefix = options.getString('prefix').toLowerCase().replace(/\s+/g, '');
            if (!newPrefix || newPrefix.length > 5) {
                return interaction.editReply({ content: '❌ Tiền tố không hợp lệ! Phải từ 1-5 ký tự, không dấu cách.' });
            }

            const oldPrefix = gConfig.prefix || 'mi';
            gConfig.prefix = newPrefix;
            saveConfig();

            return interaction.editReply({
                content: `✅ **Đã thay đổi tiền tố lệnh!**\n• Cũ: \`${oldPrefix}\`\n• Mới: \`${newPrefix}\`\n\nVí dụ: \`${newPrefix}daily\`, \`${newPrefix}top\`, \`${newPrefix}cash\``
            });
        }

        // ==========================================
        // 💰 LỆNH ADMIN: QUẢN LÝ XU, TEST & RESET (Chỉ Owner)
        // ==========================================
        if (commandName === 'resetbalance') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            // Chặn tất cả trừ OWNER — kể cả admin thấy lệnh nhờ cache
            if (interaction.user.id !== OWNER_ID) {
                return interaction.editReply({ content: '🚫 Bạn không có quyền dùng lệnh này.' });
            }

            const action = options.getString('action');
            const amount = options.getInteger('amount') || 0;
            const targetUser = options.getUser('người_dùng') || interaction.user;
            const targetData = getUserData(targetUser.id);
            const ownerData = getUserData(OWNER_ID);

            if (action === 'add') {
                if (amount <= 0) return interaction.editReply({ content: '❌ Nhập số xu cần thêm.' });
                targetData.balance = (targetData.balance || 0) + amount;
                saveEconomy();
                return interaction.editReply({ 
                    content: `✅ Đã thêm **+${amount.toLocaleString()} xu** cho **${targetUser.username}**.\nSố dư hiện tại: **${targetData.balance.toLocaleString()} xu**` 
                });
            }

            if (action === 'max') {
                if (!ownerData.isTesting) {
                    ownerData._preTestBalance = ownerData.balance || 100;
                    ownerData.isTesting = true;
                }
                ownerData.balance = MAX_BALANCE;
                saveEconomy();
                return interaction.editReply({ 
                    content: `🧪 **Chế độ TEST đã BẬT!**\n💰 Số dư hiện tại của Owner: **${MAX_BALANCE.toLocaleString()} xu**\n📦 Số dư trước đó (**${(ownerData._preTestBalance || 0).toLocaleString()} xu**) đã được lưu lại.\n💡 Dùng \`/resetbalance action:untest\` hoặc \`miuntest\` để khôi phục số dư cũ!` 
                });
            }

            if (action === 'untest') {
                if (ownerData._preTestBalance !== undefined) {
                    ownerData.balance = ownerData._preTestBalance;
                } else if (ownerData.balance === MAX_BALANCE) {
                    ownerData.balance = 100;
                }
                delete ownerData._preTestBalance;
                delete ownerData.isTesting;
                saveEconomy();
                return interaction.editReply({ 
                    content: `🎮 **Chế độ TEST đã TẮT!**\n💰 Số dư của Owner đã được khôi phục về: **${ownerData.balance.toLocaleString()} xu** để chơi như bình thường.` 
                });
            }

            if (action === 'resetxu') {
                const oldBalance = targetData.balance || 0;
                targetData.balance = 0;
                saveEconomy();
                return interaction.editReply({ 
                    content: `✅ Đã reset xu của **${targetUser.username}** (${targetUser.id})\n💰 **${oldBalance.toLocaleString()} xu** → **0 xu**` 
                });
            }

            if (action === 'resetxp') {
                const oldLevel = targetData.level || 0;
                const oldXp = targetData.xp || 0;
                targetData.xp = 0;
                targetData.level = 0;
                saveEconomy();
                return interaction.editReply({ 
                    content: `✅ Đã reset XP & Cấp độ của **${targetUser.username}** (${targetUser.id})\n⭐ Cấp độ cũ: **Level ${oldLevel}** (${oldXp.toLocaleString()} XP) → **Level 0 (0 XP)**` 
                });
            }

            if (action === 'resetdat') {
                const farm = getFarmData(targetUser.id);
                farm.plotsCount = 1;
                farm.plots = [{ id: 0, crop: null, plantedAt: 0, waterCount: 0, lastWateredAt: 0, withered: false }];
                farm.inventory = { seeds: {}, harvest: {} };
                saveEconomy();
                return interaction.editReply({ 
                    content: `✅ Đã reset Ruộng đất & Nông sản của **${targetUser.username}** (${targetUser.id})\n🌾 Đất đã về **1 ô cơ bản**, xóa toàn bộ cây trồng và kho nông sản.` 
                });
            }

            if (action === 'resetuser') {
                const oldBalance = targetData.balance || 0;
                const oldLevel = targetData.level || 0;
                targetData.balance = 0;
                targetData.xp = 0;
                targetData.level = 0;
                const farm = getFarmData(targetUser.id);
                farm.plotsCount = 1;
                farm.plots = [{ id: 0, crop: null, plantedAt: 0, waterCount: 0, lastWateredAt: 0, withered: false }];
                farm.inventory = { seeds: {}, harvest: {} };
                saveEconomy();
                return interaction.editReply({ 
                    content: `✅ Đã reset toàn bộ dữ liệu (Xu, XP, Đất) của **${targetUser.username}** (${targetUser.id})\n- 💰 Xu: **${oldBalance.toLocaleString()}** → **0**\n- ⭐ Cấp: **Level ${oldLevel}** → **Level 0**\n- 🌾 Đất: Về 1 ô mặc định.` 
                });
            }

            if (action === 'resetall') {
                let count = 0;
                for (const uid in economyData) {
                    economyData[uid].balance = 0;
                    economyData[uid].xp = 0;
                    economyData[uid].level = 0;
                    if (economyData[uid].farm) {
                        economyData[uid].farm.plotsCount = 1;
                        economyData[uid].farm.plots = [{ id: 0, crop: null, plantedAt: 0, waterCount: 0, lastWateredAt: 0, withered: false }];
                        economyData[uid].farm.inventory = { seeds: {}, harvest: {} };
                    }
                    count++;
                }
                saveEconomy();

                const resetContainer = new ContainerBuilder()
                    .setAccentColor(0x2ECC71)
                    .addTextDisplayComponents(
                        new TextDisplayBuilder().setContent('## ✅ Đã Reset Toàn Bộ Hệ Thống')
                    )
                    .addSeparatorComponents(
                        new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true)
                    )
                    .addTextDisplayComponents(
                        new TextDisplayBuilder().setContent(
                            `Đã xóa **xu**, **XP/cấp độ** và **ruộng đất** của **${count} người dùng** (bao gồm cả Owner).\n` +
                            `- 💰 Xu → **0**\n` +
                            `- ✨ XP → **0**\n` +
                            `- 🌟 Cấp độ → **Level 0**\n` +
                            `- 🌾 Đất → **1 ô mặc định**`
                        )
                    );

                return interaction.editReply({
                    components: [resetContainer], flags: MessageFlags.IsComponentsV2
                });
            }
        }

        // ==========================================
        // 🚫 LỆNH /banminigame & /unbanminigame (Admin & Owner)
        // ==========================================
        if (commandName === 'banminigame') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const isOwner = interaction.user.id === OWNER_ID ||
                            (client.application?.owner && (
                                client.application.owner.id === interaction.user.id ||
                                client.application.owner.members?.has?.(interaction.user.id)
                            ));
                            
            if (interaction.guild?.id !== HOME_GUILD_ID) {
                return interaction.editReply({ content: '🚫 Lệnh này chỉ được phép sử dụng trong Máy Chủ Hỗ Trợ của bot!' });
            }

            if (!isOwner) {
                return interaction.editReply({ content: '🚫 Lệnh này chỉ dành riêng cho Owner của bot.' });
            }

            const targetUser = options.getUser('người_dùng');
            const timeStr = options.getString('thời_gian');
            let durationMs = null;
            if (timeStr) {
                durationMs = parseDuration(timeStr);
                if (!durationMs || durationMs < 5000) {
                    return interaction.editReply({ content: '❌ Thời gian không hợp lệ. Ví dụ: `10m`, `1h`, `1d`' });
                }
            }
            const reason = options.getString('lý_do') || 'Vi phạm quy định giải trí (Ban thủ công)';
            
            const banResult = applyMinigameBan(targetUser.id, reason, durationMs, interaction.user, interaction.guild?.name, interaction.guild?.id);

            let timeNotice = '';
            if (banResult.isPermanent) {
                timeNotice = '❌ **VĨNH VIỄN** (Đã đủ 10 lần vi phạm trong tháng)';
            } else if (durationMs) {
                timeNotice = `trong **${timeStr}** (Lần ${banResult.banCount}/10)`;
            } else {
                timeNotice = `trong **${banResult.banCount} ngày** (Cấp bậc: Lần ${banResult.banCount}/10)`;
            }

            return interaction.editReply({
                content: `✅ Đã **CẤM** người dùng **${targetUser.username}** (\`${targetUser.id}\`) tham gia minigame ${timeNotice}!\n📌 **Lý do:** ${reason}\n🔢 **Lần ban thứ:** ${banResult.banCount}/10 trong tháng này.\n💌 *Đã gửi DM và ghi log vào kênh theo dõi.*`
            });
        }

        if (commandName === 'unbanminigame') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const isOwner = interaction.user.id === OWNER_ID ||
                            (client.application?.owner && (
                                client.application.owner.id === interaction.user.id ||
                                client.application.owner.members?.has?.(interaction.user.id)
                            ));

            if (interaction.guild?.id !== HOME_GUILD_ID) {
                return interaction.editReply({ content: '🚫 Lệnh này chỉ được phép sử dụng trong Máy Chủ Hỗ Trợ của bot!' });
            }

            if (!isOwner) {
                return interaction.editReply({ content: '🚫 Lệnh này chỉ dành riêng cho Owner của bot.' });
            }

            const targetUser = options.getUser('người_dùng');
            const uData = getUserData(targetUser.id);
            if (uData.minigameBan) {
                delete uData.minigameBan;
                flushEconomy();
            }

            await sendMinigameBanNotice(targetUser.id, false, '', interaction.user, interaction.guild?.name, null, null, interaction.guild?.id);

            const curCount = uData?.banHistory?.count || 0;
            return interaction.editReply({
                content: `✅ Đã **GỠ CẤM** minigame cho người dùng **${targetUser.username}** (\`${targetUser.id}\`). Người này hiện có thể chơi lại bình thường!\n📊 **Lịch sử tháng này:** ${curCount}/10 lần (Nếu tái phạm sẽ tính tiếp cấp bậc +1).\n📬 *Đã gửi DM và ghi log vào kênh theo dõi.*`
            });
        }

        // ==========================================
        // ⏰ LỆNH /remind (Đặt lịch nhắc)
        // ==========================================
        if (commandName === 'remind') {
            await interaction.deferReply();
            const timeStr = options.getString('thời_gian');
            const content = options.getString('nội_dung');
            const durationMs = parseDuration(timeStr);

            if (!durationMs || durationMs < 5000) {
                return interaction.editReply({ content: '❌ Khoảng thời gian không hợp lệ! Vui lòng nhập tối thiểu 5 giây (Ví dụ: `10m`, `1h30m`, `2d`, `30s`).' });
            }
            if (durationMs > 30 * 24 * 60 * 60 * 1000) {
                return interaction.editReply({ content: '❌ Thời gian nhắc nhở tối đa là 30 ngày!' });
            }

            const remId = `rem_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
            const rem = {
                id: remId,
                userId: interaction.user.id,
                channelId: interaction.channelId,
                guildId: interaction.guildId,
                content: content,
                createdAt: Date.now(),
                remindAt: Date.now() + durationMs
            };

            reminders.push(rem);
            saveReminders();
            scheduleReminder(rem);

            const remContainer = new ContainerBuilder()
                .setAccentColor(0xF1C40F)
                .addTextDisplayComponents(
                    new TextDisplayBuilder().setContent(
                        `## ⏰ Đã Đặt Lịch Nhắc Thành Công!\n` +
                        `> 👤 **Người nhận:** ${interaction.user}\n` +
                        `> ⏱️ **Thời gian hẹn:** <t:${Math.floor(rem.remindAt / 1000)}:R> (<t:${Math.floor(rem.remindAt / 1000)}:F>)\n` +
                        `> 📝 **Nội dung:** ${content}\n\n` +
                        `-# 🆔 ID: \`${remId}\` • Gõ \`minhac list\` hoặc \`minhac xoa ${remId}\` để quản lý`
                    )
                );

            return interaction.editReply({ components: [remContainer], flags: MessageFlags.IsComponentsV2 });
        }

        // ==========================================
        // ⛏️ LỆNH SLASH /daokimcuong & /mines (CHUẨN PHONG CÁCH OWO)
        // ==========================================
        if (commandName === 'daokimcuong' || commandName === 'mines') {
            const banInfo = isMinigameBanned(user.id);
            if (banInfo) {
                return interaction.reply({ 
                    content: `🚫 **BẠN ĐÃ BỊ CẤM CHƠI MINIGAME!**\n📝 **Lý do:** ${banInfo.reason || 'Vi phạm quy định'}`, 
                    flags: MessageFlags.Ephemeral 
                });
            }

            const rawBet = options.getString('tiền_cược') || options.getString('bet');
            const minesOpt = options.getInteger('số_bom') || options.getInteger('mines') || 1;
            const userData = getUserData(user.id);

            // Không nhập cược -> Đào khoáng sản miễn phí
            if (!rawBet) {
                const now = Date.now();
                const cooldown = 60 * 1000;
                if (userData.lastDaoKhoangSan && now - userData.lastDaoKhoangSan < cooldown) {
                    const leftSec = Math.ceil((cooldown - (now - userData.lastDaoKhoangSan)) / 1000);
                    return interaction.reply({ 
                        content: `⏳ Thể lực của bạn đang hồi phục! Hãy chờ **${leftSec} giây** nữa để đào khoáng sản tiếp nhé.\n💡 *Mẹo: Muốn cược xu săn mỏ kim cương 3x3 chuẩn OwO, hãy dùng \`/daokimcuong tiền_cược: 50000 số_bom: 1\`!*`,
                        flags: MessageFlags.Ephemeral 
                    });
                }
                userData.lastDaoKhoangSan = now;
                if (!userData.inventory) userData.inventory = {};

                const MINERAL_POOLS = [
                    { key: 'kim_cuong', name: 'Kim Cương Thô 💎', rarity: 'Huyền Thoại', color: 0x00FFA3, rate: 0.12, priceRange: '25,000 - 50,000 xu' },
                    { key: 'hong_ngoc', name: 'Hồng Ngọc Cổ 🔴', rarity: 'Sử Thi', color: 0xE74C3C, rate: 0.20, priceRange: '15,000 - 30,000 xu' },
                    { key: 'quang_vang', name: 'Quặng Vàng 🪙', rarity: 'Hiếm', color: 0xF1C40F, rate: 0.28, priceRange: '8,000 - 18,000 xu' },
                    { key: 'quang_sat', name: 'Quặng Sắt 🪨', rarity: 'Thường', color: 0x95A5A6, rate: 0.25, priceRange: '3,000 - 7,000 xu' },
                    { key: 'da_cuoi', name: 'Đá Cuội / Thạch Anh 🪨', rarity: 'Phổ Thông', color: 0x7F8C8D, rate: 0.15, priceRange: '1,000 - 2,500 xu' }
                ];

                const rand = Math.random();
                let cumRate = 0;
                let chosen = MINERAL_POOLS[MINERAL_POOLS.length - 1];
                for (const m of MINERAL_POOLS) {
                    cumRate += m.rate;
                    if (rand <= cumRate) {
                        chosen = m;
                        break;
                    }
                }

                userData.inventory[chosen.key] = (userData.inventory[chosen.key] || 0) + 1;
                saveEconomy();

                const mineFreeEmbed = new EmbedBuilder()
                    .setColor(chosen.color)
                    .setTitle('⛏️ KHAI THÁC KHOÁNG SẢN THÀNH CÔNG!')
                    .setDescription(
                        `🎉 **${user.username}** đã vác cuốc vào hang sâu và khai thác được:\n\n` +
                        `✨ **${chosen.name}**\n` +
                        `• **Phẩm cấp:** \`${chosen.rarity}\`\n` +
                        `• **Giá trị ước tính:** \`${chosen.priceRange}\`\n\n` +
                        `📦 Đã cất vào kho đồ! Dùng \`mikho\` (hoặc \`mikho bán\`) để bán lấy xu.\n` +
                        `🎲 *Thử vận may cược xu tại hầm mỏ 3x3: \`/daokimcuong tiền_cược: 50000 số_bom: 1\`!*`
                    )
                    .setThumbnail(user.displayAvatarURL())
                    .setFooter({ text: 'Cooldown khai thác: 60s' })
                    .setTimestamp();

                return interaction.reply({ embeds: [mineFreeEmbed] });
            }

            if (diamondMineGames.has(user.id)) {
                return interaction.reply({ content: '❌ Bạn đang có 1 ván Đào Kim Cương chưa hoàn tất! Hãy tiếp tục đào hoặc bấm Cash Out ở tin nhắn cũ.', flags: MessageFlags.Ephemeral });
            }

            const { bet, error } = parseBetGlobal(rawBet, userData.balance);
            if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

            const clampedMines = Math.max(1, Math.min(8, minesOpt));
            userData.balance -= bet;
            saveEconomy();

            const game = createMineGame(user.id, guild.id, bet, clampedMines);
            diamondMineGames.set(user.id, game);

            const rows = buildMineGridRows(game);
            const embed = buildMineEmbed(game, 'playing');

            const sent = await interaction.reply({ embeds: [embed], components: rows, fetchReply: true });
            game.message = sent;

            game.timeoutHandle = setTimeout(async () => {
                if (diamondMineGames.get(user.id) === game) {
                    diamondMineGames.delete(user.id);
                    game.isGameOver = true;
                    if (game.diamondsFound > 0) {
                        const autoWin = game.currentCashOut;
                        const uData = getUserData(user.id);
                        uData.balance += autoWin;
                        saveEconomy();
                        const timeoutEmbed = buildMineEmbed(game, 'cashed_out');
                        await sent.edit({ embeds: [timeoutEmbed], components: buildMineGridRows(game) }).catch(() => null);
                    } else {
                        const uData = getUserData(user.id);
                        uData.balance += game.bet; // hoàn cược
                        saveEconomy();
                        const cancelEmbed = new EmbedBuilder()
                            .setColor(0x2B2D31)
                            .setDescription(`⏰ <@${game.userId}> **hết thời gian thao tác!** Đã hủy ván và hoàn trả \`${game.bet.toLocaleString()} xu\``);
                        await sent.edit({ embeds: [cancelEmbed], components: buildMineGridRows(game) }).catch(() => null);
                    }
                }
            }, 60_000);

            return;
        }

        // ==========================================
        // 🎴 LỆNH SLASH /caothap
        // ==========================================
        if (commandName === 'caothap') {
            const banInfo = isMinigameBanned(user.id);
            if (banInfo) {
                return interaction.reply({ 
                    content: `🚫 **BẠN ĐÃ BỊ CẤM CHƠI MINIGAME!**\n📝 **Lý do:** ${banInfo.reason || 'Vi phạm quy định'}`, 
                    flags: MessageFlags.Ephemeral 
                });
            }

            const rawBet = options.getString('tiền_cược');
            const userData = getUserData(user.id);

            if (highLowGames.has(user.id)) {
                return interaction.reply({ content: '❌ Bạn đang có 1 ván bài Cao Thấp chưa xong! Hãy bấm nút ở tin nhắn cũ để tiếp tục.', flags: MessageFlags.Ephemeral });
            }

            const { bet, error } = parseBetGlobal(rawBet, userData.balance);
            if (error) return interaction.reply({ content: error, flags: MessageFlags.Ephemeral });

            userData.balance -= bet;
            saveEconomy();

            const deck = hiloCreateDeck();
            const startCard = hiloDraw(deck);

            const game = {
                userId: user.id,
                guildId: guild.id,
                bet,
                deck,
                currentCard: startCard,
                streak: 0,
                currentMultiplier: 1.0,
                history: [startCard.label],
                message: null,
                timeoutHandle: null
            };
            highLowGames.set(user.id, game);

            const embed = buildHiLoEmbed(game, 'Lá bài khởi đầu đã lật! Hãy dự đoán lá tiếp theo **Cao Hơn** hay **Thấp Hơn**.');
            const rows = buildHiLoControls(game, false);

            const sent = await interaction.reply({ embeds: [embed], components: rows, fetchReply: true });
            game.message = sent;
            scheduleHiLoTimeout(game, sent);

            return;
        }

        // ==========================================
        // 📝 LỆNH /sendembed — Tạo và gửi embed tùy chỉnh
        // ==========================================
        if (commandName === 'sendembed') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            const targetChannel = options.getChannel('kênh');
            const title = options.getString('tiêu_đề');
            const rawContent = options.getString('nội_dung').replace(/\\n/g, '\n');
            const color = options.getString('màu') || '#5865F2';
            const thumbnail = options.getString('ảnh_nhỏ');
            const image = options.getString('ảnh_lớn');
            const footer = options.getString('footer');
            const addSupport = true; // Nút hỗ trợ luôn bắt buộc

            // Validate màu HEX
            const hexColor = /^#[0-9A-Fa-f]{6}$/.test(color) ? color : '#5865F2';

            const embed = new EmbedBuilder()
                .setColor(hexColor)
                .setTitle(title)
                .setDescription(rawContent)
                .setTimestamp();

            if (thumbnail) embed.setThumbnail(thumbnail);
            if (image) embed.setImage(image);
            if (footer) embed.setFooter({ text: footer });

            // Xây dựng hàng nút bấm (tối đa 3 nút custom + 1 nút hỗ trợ cố định)
            const buttons = [];

            for (let i = 1; i <= 3; i++) {
                const btnName = options.getString(`nút${i}_tên`);
                const btnLink = options.getString(`nút${i}_link`);
                if (btnName && btnLink) {
                    buttons.push(
                        new ButtonBuilder().setLabel(btnName).setStyle(ButtonStyle.Link).setURL(btnLink)
                    );
                }
            }

            if (addSupport) {
                buttons.push(
                    new ButtonBuilder().setLabel('🌐 Máy Chủ Hỗ Trợ').setStyle(ButtonStyle.Link).setURL('https://discord.gg/gBUHY3qph2')
                );
            }

            const components = buttons.length > 0
                ? [new ActionRowBuilder().addComponents(buttons)]
                : [];

            const sent = await targetChannel.send(embedToV2Payload(embed, { components, mimiUi: { preserve: true } })).catch(() => null);
            if (!sent) return interaction.editReply({ content: '❌ Bot không thể gửi vào kênh đó (Kiểm tra quyền).' });

            return interaction.editReply({ content: `✅ Đã gửi embed vào ${targetChannel}!` });
        }

        // ==========================================
        // 🖼️ LỆNH /avatar — 2 loại: profile toàn cầu / ảnh tại server
        // ==========================================
        if (commandName === 'avatar') {
            const targetUser = options.getUser('người_dùng') || interaction.user;
            const loai = options.getString('loại') || 'global';

            let avatarURL, title;

            if (loai === 'server') {
                const targetMember = await guild.members.fetch(targetUser.id).catch(() => null);
                if (!targetMember) {
                    return interaction.reply({ content: '❌ Không tìm thấy thành viên này trong server.', flags: MessageFlags.Ephemeral });
                }
                // displayAvatarURL lấy ảnh server nếu có, fallback về global
                avatarURL = targetMember.displayAvatarURL({ dynamic: true, size: 1024 });
                const hasServerAvatar = targetMember.avatar !== null;
                title = hasServerAvatar
                    ? `🏠 Ảnh tại máy chủ của ${targetUser.username}`
                    : `🏠 ${targetUser.username} chưa đặt ảnh riêng tại server — hiển thị ảnh profile`;
            } else {
                avatarURL = targetUser.displayAvatarURL({ dynamic: true, size: 1024 });
                title = `🌐 Ảnh Profile của ${targetUser.username}`;
            }

            const embed = new EmbedBuilder()
                .setColor('#5865F2')
                .setTitle(title)
                .setImage(avatarURL)
                .setDescription(`[📥 Tải ảnh gốc](${avatarURL})`)
                .setFooter({ text: `ID: ${targetUser.id}` })
                .setTimestamp();
            return interaction.reply(embedToV2Payload(embed));
        }

        // ==========================================
        // 😄 LỆNH /addemoji — Thêm emoji từ server khác
        // ==========================================
        // 😄 LỆNH /addemoji — Thêm emoji tùy chỉnh vào server
        // ==========================================
        if (commandName === 'setupemoji' || commandName === 'addemoji') {
            const expressionPermission = PermissionFlagsBits.ManageGuildExpressions;
            if (!interaction.memberPermissions?.has(expressionPermission)) {
                return interaction.reply({ content: '❌ Bạn cần quyền Quản lý biểu cảm máy chủ.', flags: MessageFlags.Ephemeral });
            }
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            if (!guild.members.me?.permissions.has(expressionPermission)) return interaction.editReply({ content: '❌ Bot cần quyền Quản lý biểu cảm máy chủ.' });
            try {
                if (commandName === 'setupemoji') {
                    const result = await installGuildEmojis(guild, { reason: `Cài bộ emoji Mimi bởi ${interaction.user.id}` });
                    const icons = result.created.join(' ');
                    const failures = result.failed.map(item => `• \`${item.name}\`: ${item.reason}`).join('\n');
                    return interaction.editReply({ content: `✨ **Bộ emoji Mimi**\nTạo mới: **${result.created.length}** • Đã có: **${result.reused.length}** • Chưa cài được: **${result.failed.length}**\n${icons}${failures ? '\n' + failures : ''}\n-# Giao diện bot vẫn có emoji dự phòng khi máy chủ hết chỗ.` });
                }
                const source = options.getString('nguồn');
                const attachment = options.getAttachment('ảnh');
                if (!source && !attachment) return interaction.editReply({ content: '📖 Dán emoji Discord, link ảnh/trang emoji.gg hoặc discadia, hoặc đính kèm ảnh tại mục ảnh.' });
                const image = await importEmojiImage(source, { attachment, name: options.getString('tên'), cache: client.emojis.cache });
                const emoji = await guild.emojis.create({ attachment: image.buffer, name: image.name, reason: `Thêm emoji bởi ${interaction.user.id}` });
                return interaction.editReply({ content: `✅ **Đã thêm emoji**\nBiểu tượng: ${emoji}\nTên: \`:${emoji.name}:\`\nSao chép: \`<${emoji.animated ? 'a' : ''}:${emoji.name}:${emoji.id}>\`` });
            } catch (error) {
                const detail = error.code === 30008 ? 'Máy chủ đã hết chỗ emoji.' : error.code === 50013 ? 'Bot thiếu quyền thêm emoji.' : error.message;
                return interaction.editReply({ content: `❌ Không thể cài emoji: ${detail}` });
            }
        }

        // ==========================================
        // 🗑️ LỆNH /clear — Xóa tin nhắn hàng loạt
        // ==========================================
        if (commandName === 'clear') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            const amount = options.getInteger('số_lượng');
            const deleted = await interaction.channel.bulkDelete(amount, true).catch(err => {
                console.error('❌ [clear]', err.message);
                return null;
            });

            if (!deleted) {
                return interaction.editReply({ content: '❌ Không thể xóa tin nhắn! Có thể tin nhắn quá cũ (>14 ngày) hoặc Bot thiếu quyền **Manage Messages**.' });
            }

            const reply = await interaction.editReply({ content: `🗑️ Đã xóa **${deleted.size} tin nhắn** thành công!` });
            setTimeout(() => interaction.deleteReply().catch(() => null), 4000);
            return;
        }

        // ==========================================
        // 👢 LỆNH /kick — Kick thành viên
        // ==========================================
        if (commandName === 'kick') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            const target = options.getMember('thành_viên');
            const reason = options.getString('lý_do') || 'Không có lý do';

            if (!target) return interaction.editReply({ content: '❌ Không tìm thấy thành viên này.' });
            if (!target.kickable) return interaction.editReply({ content: '❌ Bot không thể kick người này (Role của họ cao hơn hoặc bằng Bot).' });
            if (target.id === interaction.user.id) return interaction.editReply({ content: '❌ Bạn không thể tự kick chính mình!' });

            try {
                await target.kick(reason);
            } catch (err) {
                console.error('❌ [kick]', err.message);
                return interaction.editReply({ content: `❌ Kick thất bại: ${err.message}` });
            }

            const embed = new EmbedBuilder()
                .setColor('#E74C3C')
                .setTitle('👢 Thành Viên Đã Bị Kick')
                .addFields(
                    { name: '👤 Thành viên', value: `${target.user.tag} (\`${target.id}\`)`, inline: true },
                    { name: '🛡️ Thực hiện bởi', value: `${interaction.user.tag}`, inline: true },
                    { name: '📋 Lý do', value: reason.slice(0, 1000) }
                )
                .setTimestamp();

            await interaction.channel.send(embedToV2Payload(embed)).catch(() => null);
            await sendModLog(guild, gConfig, { embeds: [embed] });
            await recordModAction(guild, gConfig, target.id, 'kick', reason, interaction.user.tag);
            return interaction.editReply({ content: `✅ Đã kick **${target.user.tag}** khỏi server.` });
        }

        // ==========================================
        // 🔨 LỆNH /ban — Ban thành viên
        // ==========================================
        if (commandName === 'ban') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            const target = options.getMember('thành_viên');
            const reason = options.getString('lý_do') || 'Không có lý do';
            const deletedays = options.getInteger('xóa_tin_nhắn') || 0;

            if (!target) return interaction.editReply({ content: '❌ Không tìm thấy thành viên này.' });
            if (!target.bannable) return interaction.editReply({ content: '❌ Bot không thể ban người này (Role của họ cao hơn hoặc bằng Bot).' });
            if (target.id === interaction.user.id) return interaction.editReply({ content: '❌ Bạn không thể tự ban chính mình!' });

            try {
                await target.ban({ reason, deleteMessageDays: deletedays });
            } catch (err) {
                console.error('❌ [ban]', err.message);
                return interaction.editReply({ content: `❌ Ban thất bại: ${err.message}` });
            }

            const embed = new EmbedBuilder()
                .setColor('#C0392B')
                .setTitle('🔨 Thành Viên Đã Bị Ban')
                .addFields(
                    { name: '👤 Thành viên', value: `${target.user.tag} (\`${target.id}\`)`, inline: true },
                    { name: '🛡️ Thực hiện bởi', value: `${interaction.user.tag}`, inline: true },
                    { name: '📋 Lý do', value: reason.slice(0, 1000) },
                    { name: '🗑️ Xóa tin nhắn', value: deletedays > 0 ? `${deletedays} ngày gần đây` : 'Không xóa', inline: true }
                )
                .setTimestamp();

            await interaction.channel.send(embedToV2Payload(embed)).catch(() => null);
            await sendModLog(guild, gConfig, { embeds: [embed] });
            await recordModAction(guild, gConfig, target.id, 'ban', reason, interaction.user.tag);
            return interaction.editReply({ content: `✅ Đã ban **${target.user.tag}** khỏi server.` });
        }

        // ==========================================
        // 🔇 LỆNH /mute — Timeout thành viên
        // ==========================================
        if (commandName === 'mute') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            const target = options.getMember('thành_viên');
            const reason = options.getString('lý_do') || 'Không có lý do';

            if (!target) return interaction.editReply({ content: '❌ Không tìm thấy thành viên này.' });
            if (!target.moderatable) return interaction.editReply({ content: '❌ Bot không thể mute người này (Role của họ cao hơn hoặc bằng Bot).' });
            if (target.id === interaction.user.id) return interaction.editReply({ content: '❌ Bạn không thể tự mute chính mình!' });
            if (target.user.bot) return interaction.editReply({ content: '❌ Không thể mute bot.' });

            // Thời gian mute LUÔN do hệ thống leo thang quyết định (1 phút → 7 ngày qua 5 lần),
            // dùng chung 1 bộ đếm với mute tự động (vi phạm từ cấm...).
            const result = await applyEscalatedMute(guild, gConfig, target, interaction.user.tag, reason);
            if (!result) return interaction.editReply({ content: '❌ Không thể mute thành viên này.' });
            if (result.error) {
                return interaction.editReply({
                    content: result.error === 'not_moderatable'
                        ? '❌ Bot không thể mute người này (Role của họ cao hơn hoặc bằng Bot, hoặc Bot thiếu quyền **Moderate Members**).'
                        : `❌ Mute thất bại: ${result.message || 'Discord API từ chối'}`
                });
            }

            await interaction.channel.send(embedToV2Payload(result.embed)).catch(() => null);
            return interaction.editReply({ content: `✅ Đã mute **${target.user.tag}** — lần thứ **${result.muteNumber}** → thời gian **${result.label}** (hết hạn lúc ${result.expireVN}).` });
        }

        // ==========================================
        // ⚠️ LỆNH /canhcao — Cảnh cáo thủ công, dùng chung bộ đếm với cảnh cáo tự động
        // Cứ 5 lần Cảnh Cáo (thủ công + tự động) -> tự động Mute
        // ==========================================
        if (commandName === 'unmute') {
            await interaction.deferReply();
            if (!interaction.member.permissions.has(PermissionFlagsBits.ModerateMembers)) {
                return interaction.editReply({ content: '❌ Bạn cần quyền **Moderate Members** để dùng lệnh này.' });
            }
            const target = options.getMember('thành_viên');
            const reason = options.getString('lý_do') || 'Không có';
            if (!target) return interaction.editReply({ content: '❌ Không tìm thấy thành viên này.' });
            
            try {
                await target.timeout(null, reason);
                const gConfig = getGuildConfig(interaction.guild.id);
                if (gConfig.isModLogSetup) {
                    const embed = new EmbedBuilder()
                        .setColor('#2ECC71')
                        .setTitle('🔊 Thành Viên Được Gỡ Mute')
                        .addFields(
                            { name: '👤 Thành viên', value: `${target.user.tag} (${target.id})`, inline: true },
                            { name: '👮 Người gỡ', value: `${interaction.user.tag}`, inline: true },
                            { name: '📝 Lý do', value: reason }
                        )
                        .setTimestamp();
                    sendModLog(interaction.guild, gConfig, embedToV2Payload(embed));
                }
                return interaction.editReply({ content: `✅ Đã gỡ mute cho **${target.user.tag}**.` });
            } catch (e) {
                return interaction.editReply({ content: '❌ Có lỗi xảy ra hoặc bot không đủ quyền để gỡ mute.' });
            }
        }

        if (commandName === 'canhcao') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            const target = options.getMember('thành_viên');
            const reason = options.getString('lý_do') || 'Không có lý do';

            if (!target) return interaction.editReply({ content: '❌ Không tìm thấy thành viên này.' });
            if (target.id === interaction.user.id) return interaction.editReply({ content: '❌ Bạn không thể tự cảnh cáo chính mình!' });
            if (target.user.bot) return interaction.editReply({ content: '❌ Không thể cảnh cáo bot.' });

            const actionResult = await recordModAction(guild, gConfig, target.id, 'warn', reason, interaction.user.tag);
            const record = gConfig.modHistory[target.id];
            const warnCount = record.warnCount;
            const remainder = warnCount % 5;
            const untilMute = remainder === 0 ? 0 : 5 - remainder;

            const embed = new EmbedBuilder()
                .setColor('#E67E22')
                .setTitle('⚠️ Thành Viên Đã Bị Cảnh Cáo')
                .addFields(
                    { name: '👤 Thành viên', value: `${target.user.tag} (\`${target.id}\`)`, inline: true },
                    { name: '🛡️ Thực hiện bởi', value: `${interaction.user.tag}`, inline: true },
                    { name: '📶 Lần cảnh cáo thứ', value: `${warnCount}`, inline: true },
                    { name: '📋 Lý do', value: reason.slice(0, 1000) }
                )
                .setFooter({ text: untilMute > 0 ? `Còn ${untilMute} lần nữa sẽ tự động Mute` : 'Đã đủ 5 lần cảnh cáo → tự động Mute!' })
                .setTimestamp();

            await interaction.channel.send(embedToV2Payload(embed)).catch(() => null);
            await sendModLog(guild, gConfig, { embeds: [embed] });

            const failureMessages = describeEscalationFailures(actionResult, target.user.tag);
            for (const fm of failureMessages) {
                await interaction.channel.send({ content: fm }).catch(() => null);
            }

            return interaction.editReply({ content: `✅ Đã cảnh cáo **${target.user.tag}** — lần thứ **${warnCount}**.` });
        }

        // ==========================================
        // 🛠️ LỆNH /kyluat — Xem hoặc chỉnh tay số đếm Cảnh cáo/Mute/Kick/Ban
        // Dùng khi admin cần "chia lại" cho khớp mốc thời gian mong muốn.
        // ==========================================
        if (commandName === 'kyluat') {
            const targetUser = options.getUser('thành_viên') || interaction.user;
            const field = options.getString('loại');
            const value = options.getInteger('giá_trị');

            const isSelf = targetUser.id === interaction.user.id;
            const hasManageGuild = interaction.member.permissions.has(PermissionFlagsBits.ManageGuild);

            if (!isSelf && !hasManageGuild) {
                return interaction.reply({ content: '🚫 Bạn không có quyền kiểm tra lịch sử kỷ luật của người khác.', flags: MessageFlags.Ephemeral });
            }
            if ((field || value !== null) && !hasManageGuild) {
                return interaction.reply({ content: '🚫 Bạn không có quyền chỉnh sửa số đếm kỷ luật.', flags: MessageFlags.Ephemeral });
            }

            if (!gConfig.modHistory) gConfig.modHistory = {};
            if (!gConfig.modHistory[targetUser.id]) {
                gConfig.modHistory[targetUser.id] = { warnCount: 0, muteCount: 0, kickCount: 0, banCount: 0, historyLog: [] };
            }
            const record = gConfig.modHistory[targetUser.id];
            if (record.warnCount === undefined) record.warnCount = 0;
            if (!record.historyLog) record.historyLog = [];

            // Admin chỉnh sửa số đếm kỷ luật
            if (field && value !== null) {
                const labelMap = { warnCount: 'Cảnh cáo', muteCount: 'Mute', kickCount: 'Kick', banCount: 'Ban' };
                const oldValue = record[field] || 0;
                record[field] = value;
                record.historyLog.push({
                    type: 'admin_edit',
                    reason: `Chỉnh sửa số lần ${labelMap[field]}: ${oldValue} -> ${value}`,
                    moderator: interaction.user.tag,
                    timestamp: Date.now()
                });
                saveConfig();
                return interaction.reply({ content: `✅ Đã cập nhật **${labelMap[field]}** = **${value}** cho ${targetUser.username}.`, flags: MessageFlags.Ephemeral });
            } else if (field && value === null) {
                return interaction.reply({ content: '❌ Bạn chọn **loại** nhưng chưa nhập **giá_trị** muốn đặt.', flags: MessageFlags.Ephemeral });
            }

            // Hiển thị lịch sử vi phạm chi tiết dạng phân trang (Components V2)
            const pageData = buildDisciplinePage(targetUser, gConfig, 1, interaction.user.id);
            return interaction.reply(embedToV2Payload(pageData.embeds[0], { components: pageData.components, ephemeral: true }));
        }

        // ==========================================
        // 📋 LỆNH /setupmodlog — Bật/Tắt kênh nhật ký quản trị riêng cho Admin
        // ==========================================
        if (commandName === 'setupmodlog') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const state = options.getString('trạng_thái');

            if (state === 'off') {
                if (!gConfig.isModLogSetup) return interaction.editReply({ content: 'ℹ️ Hệ thống nhật ký quản trị chưa được bật.' });
                gConfig.isModLogSetup = false; saveConfig();
                return interaction.editReply({ content: '🔌 Đã **TẮT** hệ thống nhật ký quản trị. (Kênh cũ vẫn giữ nguyên, dùng `/setupmodlog Bật` để ghi log trở lại.)' });
            }

            gConfig.isModLogSetup = true;
            const modLogChan = await getOrCreateModLogChannel(guild, gConfig);
            if (!modLogChan) {
                gConfig.isModLogSetup = false; saveConfig();
                return interaction.editReply({ content: '❌ Không thể tạo kênh nhật ký (kiểm tra quyền **Manage Channels** của Bot).' });
            }
            saveConfig();

            return interaction.editReply({ content: `✅ Đã **BẬT** hệ thống nhật ký quản trị tại ${modLogChan} — chỉ **Admin** thấy được kênh này.\n📋 Từ giờ mọi lượt kick/ban/mute, tin nhắn bị sửa/xóa, đổi biệt danh/tên/avatar đều sẽ được ghi lại tự động.` });
        }

                if (commandName === 'caonhanh' || commandName === 'cauca') {
            const count = commandName === 'cauca' ? 1 : (options.getInteger('so_lan') || 10);
            const res = executeFishing(user.id, user.username, user.displayAvatarURL(), count);
            if (!res.ok) {
                return interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
            }
            return interaction.reply({ embeds: [res.embed] });
        }

        if (commandName === 'timnhanh' || commandName === 'timdo') {
            const isFast = commandName === 'timnhanh';
            const count = isFast ? (options.getInteger('so_lan') || 10) : 1;
            const res = executeSearching(user.id, user.username, user.displayAvatarURL(), count, isFast, guild?.id);
            if (!res.ok) {
                return interaction.reply({ content: res.message, flags: MessageFlags.Ephemeral });
            }
            return interaction.reply({ embeds: [res.embed] });
        }

        if (commandName === 'farm') {
            const userData = getUserData(user.id);
            const payload = buildFarmPayload(user, userData);
            return interaction.reply(payload);
        }

        if (commandName === 'shop') {
            const userData = getUserData(user.id);
            const farm = getFarmData(user.id);
            const nextPlot = farm.plots.length + 1;
            const nextPlotPrice = PLOT_UPGRADE_PRICES[nextPlot] || 0;

            const shopEmbed = new EmbedBuilder()
                .setColor('#F1C40F')
                .setTitle('🛒 SIÊU THỊ MIMI BOT')
                .setDescription(
                    `Chào mừng **${user.username}** đến với siêu thị tổng hợp!\n` +
                    `💰 **Số dư của bạn:** \`${userData.balance.toLocaleString('en-US')} xu\`\n\n` +
                    `🌱 **1. HẠT GIỐNG NÔNG TRẠI:**\n` +
                    `• 🌾 **Hạt Lúa Mì** — \`500 xu\` *(Tưới 3p/lần | Thu hoạch: 2,000 xu)*\n` +
                    `• 🍅 **Hạt Cà Chua** — \`2,000 xu\` *(Tưới 10p/lần | Thu hoạch: 8,000 xu)*\n` +
                    `• 🌽 **Hạt Bắp Ngô** — \`5,000 xu\` *(Tưới 20p/lần | Thu hoạch: 20,000 xu)*\n` +
                    `• 🍓 **Hạt Dâu Tây** — \`15,000 xu\` *(Tưới 45p/lần | Thu hoạch: 65,000 xu)*\n` +
                    `• 🍉 **Hạt Dưa Hấu** — \`40,000 xu\` *(Tưới 90p/lần | Thu hoạch: 180,000 xu)*\n` +
                    `• 🌟 **Cây Tiền Vàng** — \`100,000 xu\` *(Tưới 180p/lần | Thu hoạch: 450,000 xu)*\n\n` +
                    `🏡 **2. MỞ RỘNG Ô ĐẤT:**\n` +
                    `• Ô hiện tại: \`${farm.plots.length}/${MAX_FARM_PLOTS} ô\`\n` +
                    `• Mua thêm Ô thứ **${nextPlot <= MAX_FARM_PLOTS ? nextPlot : 'MAX'}**: ` +
                    (nextPlot <= MAX_FARM_PLOTS ? `\`${nextPlotPrice.toLocaleString()} xu\`` : `*(Đã đạt tối đa)*`) + `\n\n` +
                    `💍 **3. VẬT PHẨM ĐẶC BIỆT:**\n` +
                    `• 🎣 **Cần Câu (10 lần)** — \`10,000 xu\` *(Dùng câu cá \`micaoca\`, câu nhanh \`micaonhanh [số_lần]\`)*\n` +
                    `• 💍 **Nhẫn Cưới** — \`1,000,000 xu\` *(Dùng cầu hôn \`mikethon @user\`)*\n` +
                    `• 🖼️ **Ảnh Bìa Profile** — \`50,000 xu\` *(Đổi hình nền \`miprofile\`)*\n\n` +
                `🐾 **4. THÚ CƯNG:**\n` +
                `• *Dùng lệnh \`mipet\` để mở cửa hàng thú cưng và nhận nuôi với giá từ \`2,000,000 xu\`!*`
                )
                .setFooter({ text: 'Chọn nút bên dưới hoặc menu để mua hàng tức thì' })
                .setTimestamp();

            const selectMenu = new StringSelectMenuBuilder()
                .setCustomId('shop_seed_select')
                .setPlaceholder('🌱 Chọn loại Hạt Giống muốn mua...')
                .addOptions(
                    new StringSelectMenuOptionBuilder().setLabel('Hạt Lúa Mì (500 xu)').setValue('buy_seed_lua_mi').setEmoji('🌾').setDescription('Thu hoạch: 2,000 xu | Lớn nhanh 3p/lần'),
                    new StringSelectMenuOptionBuilder().setLabel('Hạt Cà Chua (2,000 xu)').setValue('buy_seed_ca_chua').setEmoji('🍅').setDescription('Thu hoạch: 8,000 xu | Tưới 10p/lần'),
                    new StringSelectMenuOptionBuilder().setLabel('Hạt Bắp Ngô (5,000 xu)').setValue('buy_seed_bap').setEmoji('🌽').setDescription('Thu hoạch: 20,000 xu | Tưới 20p/lần'),
                    new StringSelectMenuOptionBuilder().setLabel('Hạt Dâu Tây (15,000 xu)').setValue('buy_seed_dau_tay').setEmoji('🍓').setDescription('Thu hoạch: 65,000 xu | Tưới 45p/lần'),
                    new StringSelectMenuOptionBuilder().setLabel('Hạt Dưa Hấu (40,000 xu)').setValue('buy_seed_dua_hau').setEmoji('🍉').setDescription('Thu hoạch: 180,000 xu | Tưới 90p/lần'),
                    new StringSelectMenuOptionBuilder().setLabel('Cây Tiền Vàng (100,000 xu)').setValue('buy_seed_cay_vang').setEmoji('🌟').setDescription('Thu hoạch: 450,000 xu | Cực thịnh 3h/lần')
                );

            const rowMenu = new ActionRowBuilder().addComponents(selectMenu);

            const rowButtons1 = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('shop_buy_plot').setLabel(`🚜 Mua Thêm Đất (${nextPlot <= MAX_FARM_PLOTS ? nextPlotPrice.toLocaleString() + ' xu' : 'Đã Đạt Max'})`).setStyle(ButtonStyle.Success).setDisabled(nextPlot > MAX_FARM_PLOTS),
            new ButtonBuilder().setCustomId('buy_ring').setLabel('💍 Mua Nhẫn Cưới').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('buy_bg').setLabel('🖼️ Nền Profile').setStyle(ButtonStyle.Secondary)
        );
        const rowButtons2 = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('buy_fishing_rod').setLabel('🎣 Mua Cần Câu (50k)').setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId('buy_cuoc').setLabel('⛏️ Mua Cuốc (50k)').setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId('farm_open_btn').setLabel('🧑‍🌾 Vào Nông Trại').setStyle(ButtonStyle.Success)
        );

        return interaction.reply({ embeds: [shopEmbed], components: [rowMenu, rowButtons1, rowButtons2] });
        }

        if (commandName === 'help') {
            const introEmbed = new EmbedBuilder()
                .setColor('#5865F2')
                .setAuthor({ name: client.user.username, iconURL: client.user.displayAvatarURL() })
                .setTitle('👋 Xin chào! Mình là MimiBot')
                .setDescription(
                    '> Mình là bot đa năng được thiết kế riêng để hỗ trợ quản lý và vận hành cộng đồng Discord của bạn.\n\n' +
                    '**Mình có thể làm được những gì?**\n' +
                    '🛠️ Khởi tạo và quản lý hệ thống kênh, ticket hỗ trợ\n' +
                    '🛡️ Xác thực thành viên mới tự động\n' +
                    '🎭 Phân vai trò bằng Emoji Reaction\n' +
                    '🕒 Chấm công và báo cáo giờ làm hàng tuần\n' +
                    '📢 Công cụ thông báo ẩn danh cho Admin\n' +
                    '🌾 Hệ thống nông trại MIMI Farm thời gian thực\n' +
                    '🎵 Nghe nhạc đa nền tảng — hiệu ứng live, autoplay, 24/7, lyrics\n' +
                    '🎰 Hệ thống giải trí & cày cuốc XP/xu\n\n' +
                    '👇 **Chọn một danh mục bên dưới để xem hướng dẫn chi tiết:**'
                )
                .setThumbnail(client.user.displayAvatarURL({ size: 256 }))
                .setFooter({ text: `Phục vụ tại: ${guild.name}`, iconURL: guild.iconURL({ dynamic: true }) || undefined })
                .setTimestamp();

            const selectMenu = new StringSelectMenuBuilder()
                .setCustomId('help_select')
                .setPlaceholder('📂 Chọn tính năng muốn xem hướng dẫn...')
                .addOptions(
                    new StringSelectMenuOptionBuilder()
                        .setLabel('Khởi Tạo Hệ Thống')
                        .setDescription('Lệnh /setup và /resetsetup để khởi tạo server')
                        .setValue('help_setup')
                        .setEmoji('⚙️'),
                    new StringSelectMenuOptionBuilder()
                        .setLabel('Lời Chào Thành Viên Mới')
                        .setDescription('Tùy chỉnh tin nhắn welcome khi có người vào server')
                        .setValue('help_welcome')
                        .setEmoji('👋'),
                    new StringSelectMenuOptionBuilder()
                        .setLabel('Hệ Thống Ticket Hỗ Trợ')
                        .setDescription('Tạo và quản lý phòng hỗ trợ 1-1 qua Ticket')
                        .setValue('help_ticket')
                        .setEmoji('🎫'),
                    new StringSelectMenuOptionBuilder()
                        .setLabel('Xác Thực Thành Viên (Verify)')
                        .setDescription('Bật/Tắt hệ thống xác thực và quản lý quyền kênh')
                        .setValue('help_verify')
                        .setEmoji('🛡️'),
                    new StringSelectMenuOptionBuilder()
                        .setLabel('Reaction Role (Vai Trò Bằng Emoji)')
                        .setDescription('Cho thành viên tự chọn vai trò bằng cách thả Emoji')
                        .setValue('help_reaction')
                        .setEmoji('🎭'),
                    new StringSelectMenuOptionBuilder()
                        .setLabel('Chấm Công Nhân Sự')
                        .setDescription('Hệ thống Check-In/Out và báo cáo giờ làm tuần')
                        .setValue('help_attendance')
                        .setEmoji('🕒'),
                    new StringSelectMenuOptionBuilder()
                        .setLabel('Lệnh Admin Thông Báo')
                        .setDescription('Gửi thông báo ẩn danh thay mặt server (prefix)')
                        .setValue('help_admin')
                        .setEmoji('📢'),
                    new StringSelectMenuOptionBuilder()
                        .setLabel('Kiểm Duyệt & Quản Lý Server')
                        .setDescription('Avatar, Emoji, Xóa tin nhắn, Kick, Ban, Mute')
                        .setValue('help_mod')
                        .setEmoji('🛡️'),
                    new StringSelectMenuOptionBuilder()
                        .setLabel('Tiện Ích Thành Viên (AFK, v.v)')
                        .setDescription('Các lệnh cá nhân như /afk')
                        .setValue('help_utility')
                        .setEmoji('🛠️'),
                    new StringSelectMenuOptionBuilder()
                        .setLabel('Hệ Thống Giveaway')
                        .setDescription('Tạo kênh và tổ chức giveaway tặng quà')
                        .setValue('help_giveaway')
                        .setEmoji('🎉'),
                    new StringSelectMenuOptionBuilder()
                        .setLabel('Hệ Thống Góp Ý')
                        .setDescription('Tạo kênh nhận góp ý công khai và ẩn danh')
                        .setValue('help_feedback')
                        .setEmoji('📬'),
                    new StringSelectMenuOptionBuilder()
                        .setLabel('Tạo Embed Tùy Chỉnh')
                        .setDescription('Gửi tin nhắn embed với nút bấm từ bot')
                        .setValue('help_embed')
                        .setEmoji('📝'),
                    new StringSelectMenuOptionBuilder()
                        .setLabel('Hệ Thống Kinh Tế & Nông Trại')
                        .setDescription('Nông trại, gieo hạt, tưới cây, mua đất, siêu thị, daily')
                        .setValue('help_economy')
                        .setEmoji('💰'),
                    new StringSelectMenuOptionBuilder()
                        .setLabel('Trò Chơi Giải Trí & Casino')
                        .setDescription('Coinflip, Tài Xỉu, Bầu Cua, Slot, Blackjack...')
                        .setValue('help_game')
                        .setEmoji('🎰'),
                    new StringSelectMenuOptionBuilder()
                        .setLabel('Nghe Nhạc')
                        .setDescription('Phát nhạc đa nền tảng: hiệu ứng, autoplay, 24/7, lyrics...')
                        .setValue('help_music')
                        .setEmoji('🎵'),
                    new StringSelectMenuOptionBuilder()
                        .setLabel('Phòng Voice Riêng Tự Động')
                        .setDescription('Tự tạo phòng voice riêng khi vào kênh kích hoạt')
                        .setValue('help_voiceroom')
                        .setEmoji('🔊'),
                    new StringSelectMenuOptionBuilder()
                        .setLabel('Ủng Hộ Bot')
                        .setDescription('Thông tin donate & mã QR chuyển khoản duy trì bot')
                        .setValue('help_donate')
                        .setEmoji('☕')
                );

            const row = new ActionRowBuilder().addComponents(selectMenu);

            return interaction.reply({ embeds: [introEmbed], components: [row], flags: MessageFlags.Ephemeral });
        }

        if (commandName === 'configwelcome') {
            const chosenChannel = options.getChannel('kênh_welcome');
            gConfig.welcomeChannelId = chosenChannel.id;
            saveConfig();
            return interaction.reply({ content: `✅ Đã ghim kênh <#${chosenChannel.id}> làm kênh Welcome mặc định thành công!`, flags: MessageFlags.Ephemeral });
        }

        if (commandName === 'setwelcome') {
            const outMsg = options.getString('tin_nhắn_ngoài');
            const mainMsg = options.getString('nội_dung_chính');
            const thumb = options.getString('ảnh_nhỏ_phải');
            const bigImg = options.getString('ảnh_lớn_dưới');

            if (outMsg) gConfig.contentMessage = outMsg;
            if (mainMsg) gConfig.embedDescription = mainMsg === 'xóa' ? "" : mainMsg;
            
            if (thumb) {
                if (thumb === 'xóa') gConfig.embedThumbnail = null;
                else if (thumb.startsWith('http')) gConfig.embedThumbnail = thumb;
            }
            if (bigImg) {
                if (bigImg === 'xóa') gConfig.embedImage = null;
                else if (bigImg.startsWith('http')) gConfig.embedImage = bigImg;
            }

            saveConfig();
            return interaction.reply({ content: '✅ Đã cập nhật cấu hình nội dung hiển thị Welcome thành công!', flags: MessageFlags.Ephemeral });
        }

        if (commandName === 'resetwelcome') {
            gConfig.welcomeChannelId = ""; 
            gConfig.contentMessage = "Welcome {user} to {server}";
            gConfig.embedDescription = "Chào mừng bạn đã tham gia vào máy chủ nhé! 🎉";
            gConfig.embedThumbnail = null;
            gConfig.embedImage = null;
            saveConfig();
            return interaction.reply({ content: '🔄 **Đã reset cấu hình Welcome hoàn toàn!**' });
        }

        if (commandName === 'configticket') {
            const msg = options.getString('nội_dung');
            gConfig.ticketWelcomeMessage = msg; saveConfig();
            return interaction.reply({ content: `✅ Đã cấu hình lời chào Ticket thành công!`, flags: MessageFlags.Ephemeral });
        }

        
        if (commandName === 'lock') {
            await interaction.deferReply();
            if (!interaction.member.permissions.has(PermissionFlagsBits.ManageChannels)) {
                return interaction.editReply('❌ Bạn cần quyền Quản lý Kênh để dùng lệnh này!');
            }
            await interaction.channel.permissionOverwrites.edit(interaction.guild.roles.everyone, { SendMessages: false });
            return interaction.editReply('🔒 Kênh này đã bị **khóa**. Mọi người không thể nhắn tin được nữa.');
        }

        if (commandName === 'unlock') {
            await interaction.deferReply();
            if (!interaction.member.permissions.has(PermissionFlagsBits.ManageChannels)) {
                return interaction.editReply('❌ Bạn cần quyền Quản lý Kênh để dùng lệnh này!');
            }
            await interaction.channel.permissionOverwrites.edit(interaction.guild.roles.everyone, { SendMessages: null });
            return interaction.editReply('🔓 Kênh này đã được **mở khóa**. Mọi người có thể nhắn tin bình thường.');
        }

        if (commandName === 'setupconfession') return confessionService.setup(interaction);

        if (commandName === 'resetsetup') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            
            const ticketControlChan = guild.channels.cache.get(gConfig.ticketControlChannelId) || guild.channels.cache.find(ch => ch.type === ChannelType.GuildText && ch.name.includes('hỗ-trợ-ticket'));
            if (ticketControlChan) await clearBotMessages(ticketControlChan);

            const attChan = guild.channels.cache.get(gConfig.attendanceChannelId) || guild.channels.cache.find(ch => ch.type === ChannelType.GuildText && ch.name.includes('chấm-công') && !ch.name.includes('lịch-sử') && !ch.name.includes('báo-cáo'));
            if (attChan) await clearBotMessages(attChan);

            gConfig.isSetupCompleted = false; 
            saveConfig();

            return interaction.editReply({ content: '🔄 **Đã dọn dẹp các bảng nút bấm cũ thành công! (Dữ liệu giải trí toàn cầu được bảo toàn)**' });
        }

        // ==========================================
        // 🛡️ LỆNH: CHỦ ĐỘNG BẬT/TẮT XÁC THỰC (TÁCH BIỆT HOÀN TOÀN VỚI /setup, /resetsetup)
        // ==========================================
        if (commandName === 'setupverify') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const state = options.getString('trạng_thái');
            const unverifyOnMuteOpt = options.getBoolean('gỡ_xác_thực_khi_mute');

            if (unverifyOnMuteOpt !== null) {
                gConfig.unverifyOnMute = unverifyOnMuteOpt;
                saveConfig();
                await interaction.followUp({
                    content: unverifyOnMuteOpt
                        ? '🔁 Đã **BẬT**: từ giờ khi mute 1 người (trừ bot), bot sẽ tự gỡ role **Đã Xác Thực** và trả về **Chưa Xác Thực**.'
                        : '🔁 Đã **TẮT** tùy chọn gỡ xác thực khi mute.', flags: MessageFlags.Ephemeral
                }).catch(() => null);
            }

            if (state === 'on') {
                if (gConfig.isVerifySetup && !gConfig.verifyDailyMode && gConfig.verifyChannelId && guild.channels.cache.get(gConfig.verifyChannelId)) {
                    return interaction.editReply({ content: '⚠️ Hệ thống xác thực đã đang **BẬT** từ trước.\nDùng `/resetverify` nếu muốn ngắt kết nối hiện tại.' });
                }

                gConfig.verifyDailyMode = false;
                gConfig.verifyDailyMembers = {};
                await setupVerifySystem(guild, gConfig);
                const statsOn = await assignVerifyRolesToAllMembers(guild, gConfig);
                saveConfig();

                return interaction.editReply({ 
                    content: '✅ **Đã BẬT hệ thống xác thực thành công!**\n' +
                             `🔒 Đã cấp vai trò **Chưa Xác Thực** cho **${statsOn.unverifiedAssigned}** thành viên hiện có.\n` +
                             (statsOn.verifiedBotAssigned > 0 ? `🤖 Đã cấp vai trò **Đã Xác Thực** cho **${statsOn.verifiedBotAssigned}** bot khác.\n` : '') +
                             (statsOn.alreadyVerified > 0 ? `✅ **${statsOn.alreadyVerified}** thành viên đã có sẵn vai trò Đã Xác Thực, giữ nguyên.\n` : '') +
                             (statsOn.failed > 0 ? `⚠️ **${statsOn.failed}** thành viên gán role thất bại (kiểm tra vị trí role Bot).\n` : '') +
                             '⚠️ Lưu ý: Hãy đảm bảo role của Bot có vị trí (position) **cao hơn** role Chưa/Đã Xác Thực trong danh sách Roles của server.' 
                });
            }

            if (state === '24h') {
                if (gConfig.isVerifySetup && gConfig.verifyDailyMode && gConfig.verifyChannelId && guild.channels.cache.get(gConfig.verifyChannelId)) {
                    return interaction.editReply({ content: 'ℹ️ Hệ thống xác thực đã được bật. Xác thực không tự hết hạn hàng ngày; quản trị viên chủ động đặt lại khi cần.\nDùng `/resetverify` nếu muốn ngắt và tạo lại.' });
                }

                await setupVerifySystem(guild, gConfig);

                gConfig.verifyDailyMode = true;
                if (!gConfig.verifyDailyMembers) gConfig.verifyDailyMembers = {};
                const stats24h = await assignVerifyRolesToAllMembers(guild, gConfig);
                saveConfig();

                return interaction.editReply({ 
                    content: '✅ **Đã BẬT hệ thống xác thực!**\n\n' +
                             '• Thành viên bấm xác thực để nhận role **Đã Xác Thực**.\n' +
                             '• Xác thực không tự hết hạn hàng ngày; quản trị viên chủ động đặt lại khi cần.\n\n' +
                             `🔒 Đã cấp vai trò **Chưa Xác Thực** cho **${stats24h.unverifiedAssigned}** thành viên hiện có.\n` +
                             (stats24h.verifiedBotAssigned > 0 ? `🤖 Đã cấp vai trò **Đã Xác Thực** cho **${stats24h.verifiedBotAssigned}** bot khác.\n` : '') +
                             (stats24h.failed > 0 ? `⚠️ **${stats24h.failed}** thành viên gán role thất bại (kiểm tra vị trí role Bot).\n` : '') +
                             '\n⚠️ Hãy đảm bảo role Bot có vị trí **cao hơn** role Chưa/Đã Xác Thực trong danh sách Roles.'
                });
            }

            if (state === 'off') {
                if (!gConfig.isVerifySetup) {
                    return interaction.editReply({ content: 'ℹ️ Hệ thống xác thực hiện đang ở trạng thái **TẮT**.' });
                }

                await reopenLockedChannels(guild, gConfig);

                gConfig.isVerifySetup = false;
                gConfig.verifyDailyMode = false;
                gConfig.verifyDailyMembers = {};
                saveConfig();

                return interaction.editReply({ 
                    content: '🔓 **Đã TẮT hệ thống xác thực và mở lại toàn bộ kênh cho mọi người!**\n(Role và kênh xác thực vẫn được ghi nhớ — gõ `/setupverify` chọn **Bật** khi cần.)'
                });
            }
        }

        if (commandName === 'resetverify-all') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator) && interaction.user.id !== OWNER_ID) {
                return interaction.editReply({ content: '🚫 Bạn không có quyền Administrator để thực hiện thao tác này.' });
            }

            const unverifiedRole = gConfig.unverifiedRoleId ? guild.roles.cache.get(gConfig.unverifiedRoleId) : guild.roles.cache.find(r => r.name === '🔒 Chưa Xác Thực' || r.name === 'Chưa Xác Thực');
            const verifiedRole = gConfig.verifiedRoleId ? guild.roles.cache.get(gConfig.verifiedRoleId) : guild.roles.cache.find(r => r.name === '✅ Đã Xác Thực' || r.name === 'Đã Xác Thực');

            if (!verifiedRole || !unverifiedRole) {
                return interaction.editReply({ content: '❌ Hệ thống xác thực chưa được cài đặt đầy đủ role trên server này. Dùng `/setupverify` trước.' });
            }

            await guild.members.fetch().catch(() => null);
            const targetMembers = guild.members.cache.filter(m => !m.user.bot && m.roles.cache.has(verifiedRole.id));
            const count = targetMembers.size;

            if (count === 0) {
                return interaction.editReply({ content: 'ℹ️ Không có thành viên nào đang sở hữu role **Đã Xác Thực** để reset.' });
            }

            const confirmRow = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`mimi:verify:confirm_reset:${interaction.user.id}`).setLabel(`⚠️ Xác Nhận Reset (${count} người)`).setStyle(ButtonStyle.Danger),
                new ButtonBuilder().setCustomId(`mimi:verify:cancel_reset:${interaction.user.id}`).setLabel('❌ Hủy Thao Tác').setStyle(ButtonStyle.Secondary)
            );

            const confirmEmbed = new EmbedBuilder()
                .setColor('#E74C3C')
                .setTitle('⚠️ CẢNH BÁO: RESET XÁC THỰC TOÀN SERVER')
                .setDescription(
                    `Dưới đây là thao tác nguy hiểm dành cho Quản trị viên:\n\n` +
                    `• **Số thành viên bị ảnh hưởng:** **${count}** người\n` +
                    `• **Vai trò gỡ bỏ:** ${verifiedRole.name}\n` +
                    `• **Vai trò cấp lại:** ${unverifiedRole.name}\n\n` +
                    `Thao tác này sẽ gỡ toàn bộ quyền tiếp cận kênh của ${count} thành viên đến khi họ xác thực lại.\n` +
                    `Bạn có chắc chắn muốn tiếp tục?`
                )
                .setFooter({ text: 'Phiên xác nhận hết hạn sau 60 giây' });

            return interaction.editReply({ embeds: [confirmEmbed], components: [confirmRow] });
        }

        if (commandName === 'setupattendance') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const state = options.getString('trạng_thái');
            
            if (state === 'off') {
                gConfig.attendanceEnabled = false;
                saveConfig();
                return interaction.editReply({ content: '🔌 **Đã TẮT hệ thống chấm công thành công!**\nCác bảng nút bấm chấm công cũ sẽ tạm dừng phản hồi.' });
            }

            gConfig.attendanceEnabled = true;
            
            const adminOverwrites = [
                { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] },
                { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.EmbedLinks] }
            ];

            let attCategory = guild.channels.cache.get(gConfig.attendanceCategoryId) || guild.channels.cache.find(ch => ch.type === ChannelType.GuildCategory && ch.name.includes('chấm công'));
            if (!attCategory) attCategory = await guild.channels.create({ name: '📊 Hệ thống chấm công', type: ChannelType.GuildCategory });
            gConfig.attendanceCategoryId = attCategory.id;

            let attendanceChan = guild.channels.cache.get(gConfig.attendanceChannelId) || await guild.channels.create({ name: '🕒-chấm-công', type: ChannelType.GuildText, parent: attCategory.id });
            gConfig.attendanceChannelId = attendanceChan.id;

            let logChan = guild.channels.cache.get(gConfig.logChannelId) || await guild.channels.create({ name: '📜-lịch-sử-chấm-công', type: ChannelType.GuildText, parent: attCategory.id });
            gConfig.logChannelId = logChan.id;

            let reportChan = guild.channels.cache.get(gConfig.weeklyReportChannelId) || await guild.channels.create({ name: '📅-báo-cáo-tuần', type: ChannelType.GuildText, parent: attCategory.id, permissionOverwrites: adminOverwrites });
            gConfig.weeklyReportChannelId = reportChan.id;

            await clearBotMessages(attendanceChan);
            await attendanceChan.send(buildStandardSetupPanel('attendance'));
            saveConfig();
            return interaction.editReply({ content: '🟢 **Đã khởi tạo hệ thống chấm công độc lập!**\nKênh chấm công và lịch sử đã được tạo/cập nhật.' });
        }

        if (commandName === 'resetverify') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            const oldUnverifiedRole = gConfig.unverifiedRoleId ? guild.roles.cache.get(gConfig.unverifiedRoleId) : null;
            if (oldUnverifiedRole) {
                guild.channels.cache.forEach(ch => {
                    if (ch.permissionOverwrites?.cache?.has(oldUnverifiedRole.id)) {
                        ch.permissionOverwrites.delete(oldUnverifiedRole.id).catch(() => null);
                    }
                });
            }

            const oldVerifyChan = gConfig.verifyChannelId ? guild.channels.cache.get(gConfig.verifyChannelId) : null;
            if (oldVerifyChan) await clearBotMessages(oldVerifyChan);

            gConfig.unverifiedRoleId = "";
            gConfig.verifiedRoleId = "";
            gConfig.verifyChannelId = "";
            gConfig.isVerifySetup = false;
            saveConfig();

            return interaction.editReply({ content: '🔄 **Đã tắt và xóa cấu hình hệ thống xác thực thành công!**\n(Lưu ý: Bot không tự xóa role/kênh, bạn có thể xóa thủ công nếu không cần dùng nữa.)' });
        }

        // ==========================================
        // 🎭 KHỐI LỆNH: REACTION ROLE (TÁCH BIỆT HOÀN TOÀN VỚI /setup, /resetsetup)
        // ==========================================
        if (commandName === 'reactionrole-create') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            if (options.getString('mẫu')) return setupRolePreset(interaction, { settings: gConfig, save: saveConfig });

            const targetChannel = options.getChannel('kênh');
            const title = options.getString('tiêu_đề');
            const rawDesc = options.getString('nội_dung');
            const baseDescription = rawDesc ? rawDesc.replace(/\\n/g, '\n') : 'Thả Emoji tương ứng bên dưới để nhận vai trò!';

            const panelEmbed = new EmbedBuilder()
                .setColor('#5865F2')
                .setTitle(`🎭 ${title}`)
                .setDescription(`${baseDescription}\n\n*(Chưa có vai trò nào được gắn)*`)
                .setFooter({ text: 'Hệ thống Reaction Role' })
                .setTimestamp();

            const sentMessage = await targetChannel.send({ embeds: [panelEmbed] }).catch(() => null);
            if (!sentMessage) {
                return interaction.editReply({ content: '❌ Bot không thể gửi tin nhắn vào kênh đã chọn (Kiểm tra lại quyền của Bot tại kênh đó).' });
            }

            if (!gConfig.reactionRoles) gConfig.reactionRoles = {};
            gConfig.reactionRoles[sentMessage.id] = {
                channelId: targetChannel.id,
                baseDescription: baseDescription,
                roles: {}
            };
            saveConfig();

            return interaction.editReply({ 
                content: `✅ Đã tạo bảng chọn vai trò tại ${targetChannel}!\n🆔 **ID tin nhắn:** \`${sentMessage.id}\`\n➡️ Dùng \`/reactionrole-add\` kèm ID này để gắn Emoji vào Vai trò.` 
            });
        }

        if (commandName === 'reactionrole-add') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            const msgId = options.getString('id_tin_nhắn').trim();
            const emojiInput = options.getString('emoji').trim();
            const role = options.getRole('vai_trò');
            const desc = options.getString('mô_tả') || '';

            if (!gConfig.reactionRoles) gConfig.reactionRoles = {};
            const panelData = gConfig.reactionRoles[msgId];
            if (!panelData) {
                return interaction.editReply({ content: '❌ Không tìm thấy bảng Reaction Role với ID tin nhắn này. Hãy tạo bảng bằng `/reactionrole-create` trước.' });
            }

            const targetChannel = guild.channels.cache.get(panelData.channelId);
            if (!targetChannel) {
                return interaction.editReply({ content: '❌ Không tìm thấy kênh chứa bảng (Có thể kênh đã bị xóa).' });
            }

            const targetMessage = await targetChannel.messages.fetch(msgId).catch(() => null);
            if (!targetMessage) {
                return interaction.editReply({ content: '❌ Không tìm thấy tin nhắn bảng (Có thể đã bị xóa thủ công).' });
            }

            const resolved = await resolveServerEmoji(guild, emojiInput);
            if (!resolved) {
                return interaction.editReply({ content: '❌ Emoji không hợp lệ! Vui lòng chọn từ gợi ý, paste emoji server (`<:tên:id>`), gõ tên (`:tên:`) hoặc emoji Unicode (🎮).' });
            }

            const { key, display, reactTarget, isCustom, emojiObj } = resolved;

            if (panelData.roles[key]) {
                return interaction.editReply({ content: `⚠️ Emoji ${display} đã được gắn vai trò khác rồi. Hãy \`/reactionrole-remove\` trước nếu muốn đổi.` });
            }

            if (isCustom && !emojiObj) {
                const clientEmoji = client.emojis.cache.get(key);
                if (!clientEmoji) {
                    return interaction.editReply({ content: '❌ Không tìm thấy Emoji tùy chỉnh này trong server và Bot không có quyền truy cập emoji này.' });
                }
            }

            if (panelData.mode === 'select') {
                if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageRoles) || !selfAssignableRole(role, guild)) {
                    return interaction.editReply('Vai trò cần thuộc server, thấp hơn Mimi và không chứa quyền quản trị/kiểm duyệt.');
                }
                if (Object.values(panelData.roles).some(r => r.roleId === role.id)) return interaction.editReply('Vai trò đã có trong bảng.');
                if (Object.values(panelData.roles).filter(r => r.group === 'them').length >= 25) return interaction.editReply('Nhóm bổ sung tối đa25mục.');
                const updated = { ...panelData, roles: { ...panelData.roles, [key]: { roleId: role.id, display, label: role.name, description: desc, group: 'them' } } };
                await targetMessage.edit(buildPresetPanel(updated));
                gConfig.reactionRoles[msgId] = updated;
                saveConfig();
                return interaction.editReply(`Đã thêm ${role} vào bảng chọn.`);
            }

            const reacted = await targetMessage.react(reactTarget).catch(err => {
                console.error('❌ Lỗi khi thả reaction lên bảng Reaction Role:', err.message);
                return null;
            });
            if (!reacted) {
                return interaction.editReply({ content: `❌ Bot không thể thả Emoji ${display} lên tin nhắn! Vui lòng kiểm tra quyền "Add Reactions" và "Use External Emojis" của bot tại kênh này.` });
            }

            panelData.roles[key] = { roleId: role.id, display: display, description: desc };
            saveConfig();

            await updateReactionRoleEmbed(targetMessage, panelData);

            return interaction.editReply({ content: `✅ Đã gắn ${display} ➜ ${role} thành công vào bảng!` });
        }

        if (commandName === 'reactionrole-remove') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            const msgId = options.getString('id_tin_nhắn').trim();
            const emojiInput = options.getString('emoji').trim();

            const panelData = gConfig.reactionRoles ? gConfig.reactionRoles[msgId] : null;
            if (!panelData) {
                return interaction.editReply({ content: '❌ Không tìm thấy bảng Reaction Role với ID tin nhắn này.' });
            }

            const resolved = await resolveServerEmoji(guild, emojiInput);
            const key = resolved ? resolved.key : emojiInput;
            const display = resolved ? resolved.display : emojiInput;

            if (!panelData.roles[key]) {
                return interaction.editReply({ content: `⚠️ Emoji ${display} chưa được gắn vào vai trò nào trong bảng.` });
            }

            delete panelData.roles[key];
            saveConfig();

            const targetChannel = guild.channels.cache.get(panelData.channelId);
            const targetMessage = targetChannel ? await targetChannel.messages.fetch(msgId).catch(() => null) : null;
            if (targetMessage) {
                const existingReaction = targetMessage.reactions.cache.get(key);
                if (existingReaction) await existingReaction.remove().catch(() => null);
                await updateReactionRoleEmbed(targetMessage, panelData);
            }

            return interaction.editReply({ content: `✅ Đã gỡ Emoji ${display} khỏi bảng thành công!` });
        }

        if (commandName === 'reactionrole-reset') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            if (!gConfig.reactionRoles || Object.keys(gConfig.reactionRoles).length === 0) {
                return interaction.editReply({ content: 'ℹ️ Hiện không có dữ liệu Reaction Role nào để xóa.' });
            }

            for (const msgId in gConfig.reactionRoles) {
                const panelData = gConfig.reactionRoles[msgId];
                const targetChannel = guild.channels.cache.get(panelData.channelId);
                if (targetChannel) {
                    const targetMessage = await targetChannel.messages.fetch(msgId).catch(() => null);
                    if (targetMessage) await targetMessage.delete().catch(() => null);
                }
            }

            gConfig.reactionRoles = {};
            saveConfig();

            return interaction.editReply({ 
                content: '🔄 **Đã xóa toàn bộ bảng và dữ liệu Reaction Role thành công!**\n(Không ảnh hưởng đến `/setup`, `/resetsetup` hoặc bất kỳ tính năng nào khác)' 
            });
        }

        if (commandName === 'donate') {
            const donateData = buildDonateEmbed();
            return interaction.reply(embedToV2Payload(donateData.embed, { components: donateData.components }));
        }

        // ☕ Tạo/làm mới kênh donate (tách riêng khỏi /setup)
        if (commandName === 'dashboard') {
            if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
                return interaction.reply({ content: '❌ Bạn cần quyền **Quản Lý Máy Chủ** để lấy khoá Dashboard.', flags: MessageFlags.Ephemeral });
            }
            const secret = resolveDashboardSecret(config);
            if (!secret) {
                return interaction.reply({ content: '❌ Bot chưa cấu hình khoá API — chủ bot cần đặt `mimiApiToken` trong config.json (hoặc biến môi trường `MIMI_API_TOKEN`).', flags: MessageFlags.Ephemeral });
            }
            const key = createDashboardKey(secret, guild.id);
            const days = Math.round(DASHBOARD_KEY_TTL_MS / 86400000);
            const link = `${WEB_BASE_URL}/dashboard/${guild.id}?key=${encodeURIComponent(key)}`;
            return interaction.reply({
                content:
                    `🔐 **Link Dashboard của ${guild.name}**\n${link}\n\n` +
                    `Link này gắn riêng với server và có hạn **${days} ngày**. ` +
                    `Ai có link là điều khiển được nhạc + đổi cấu hình server, nên đừng chia sẻ ra ngoài. ` +
                    `Hết hạn thì gõ lại \`/dashboard\`.`, flags: MessageFlags.Ephemeral
            });
        }

        if (commandName === 'setupdonate') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const donateChan = await ensureDonateChannel(guild, gConfig);
            if (!donateChan) {
                return interaction.editReply({ content: '❌ Không thể tạo kênh donate — kiểm tra bot có quyền **Quản lý kênh** (Manage Channels) chưa.' });
            }
            return interaction.editReply({ content: `✅ Đã tạo/làm mới kênh donate: ${donateChan}\nMọi người chỉ **xem** được, thông tin chuyển khoản + mã QR luôn hiển thị sẵn.` });
        }

        
        if (commandName === 'lock') {
            await interaction.channel.permissionOverwrites.edit(interaction.guild.id, { SendMessages: false });
            return interaction.reply({ content: '🔒 Kênh đã được khóa.' });
        }
        if (commandName === 'unlock') {
            await interaction.channel.permissionOverwrites.edit(interaction.guild.id, { SendMessages: true });
            return interaction.reply({ content: '🔓 Kênh đã được mở khóa.' });
        }

        // Các tính năng cộng đồng có cùng kiểm tra quyền cho mọi server.
        if (commandName === 'level' || commandName === 'leaderboard' || commandName === 'toplv' ||
            commandName === 'levelsetup' || commandName === 'ticketroles' || commandName === 'invites' || commandName === 'topinvites' || commandName === 'invitesetup' ||
            commandName === 'boostsetup' || commandName === 'goodbye') {
            return handleCommunityCommand(interaction, {
                getConfig: getGuildConfig, save: saveConfig, getStaffMention: getAdminRoleMention,
                getCurrentLevelExp, buildRankPayload, voiceTracker: voiceXpTracker, inviteEvents, monthlyLevels
            });
        }

        if (commandName === 'lichsugiaodich') {
            let targetUser = interaction.options.getUser('nguoi_dung');
            if (targetUser && targetUser.id !== interaction.user.id) {
                const isAdmin = interaction.member?.permissions?.has(PermissionFlagsBits.Administrator) || interaction.user.id === OWNER_ID;
                if (!isAdmin) return interaction.reply({ content: '🚫 Bạn chỉ có thể xem lịch sử của chính mình!', flags: MessageFlags.Ephemeral });
            } else {
                targetUser = interaction.user;
            }

            const uData = getUserData(targetUser.id);
            if (!uData.transactions || uData.transactions.length === 0) {
                return interaction.reply({ content: `📜 **${targetUser.username}** chưa có giao dịch nào được ghi nhận.`, flags: MessageFlags.Ephemeral });
            }

            let msg = `📜 **LỊCH SỬ GIAO DỊCH CỦA ${targetUser.username.toUpperCase()}**\n\n`;
            uData.transactions.forEach((tx, i) => {
                const icon = tx.type === 'in' ? '🟢' : '🔴';
                const sign = tx.type === 'in' ? '+' : '-';
                msg += `${i+1}. ${icon} \`${sign}${tx.amount.toLocaleString()} xu\` | ${tx.desc} *(<t:${Math.floor(tx.time/1000)}:R>)*\n`;
            });
            msg += `\n💰 **Số dư hiện tại:** \`${uData.balance.toLocaleString()} xu\``;
            
            return interaction.reply({ content: msg, flags: MessageFlags.Ephemeral });
        }

        if (commandName === 'checkclone') {
            const targetUser = interaction.options.getUser('nguoi_dung');
            const targetMember = await interaction.guild?.members.fetch(targetUser.id).catch(() => null);
            
            const createdAt = targetUser.createdAt.getTime();
            const joinedAt = targetMember ? targetMember.joinedAt?.getTime() : null;
            const ageDays = (Date.now() - createdAt) / (1000 * 60 * 60 * 24);
            
            const uData = getUserData(targetUser.id);
            const totalGiveIn = (uData.transactions || []).filter(t => t.type === 'in' && t.desc.includes('Nhận từ')).reduce((sum, t) => sum + t.amount, 0);
            const totalGiveOut = (uData.transactions || []).filter(t => t.type === 'out' && t.desc.includes('Chuyển cho')).reduce((sum, t) => sum + t.amount, 0);
            
            let cloneWarning = '';
            if (ageDays < 30) cloneWarning = '⚠️ CẢNH BÁO: Tài khoản mới tạo dưới 30 ngày (Nguy cơ clone rất cao)!';
            else if (ageDays < 90) cloneWarning = 'ℹ️ LƯU Ý: Tài khoản khá mới (dưới 90 ngày).';
            else cloneWarning = '✅ Tài khoản đã tạo lâu năm.';

            const embed = new EmbedBuilder()
                .setTitle(`🔍 THÔNG TIN TÀI KHOẢN: ${targetUser.username}`)
                .setColor(ageDays < 30 ? '#FF0000' : (ageDays < 90 ? '#F1C40F' : '#2ECC71'))
                .setThumbnail(targetUser.displayAvatarURL())
                .addFields(
                    { name: '👤 ID / Username', value: `\`${targetUser.id}\` / ${targetUser.username}`, inline: true },
                    { name: '🎂 Tuổi tài khoản', value: `${Math.floor(ageDays)} ngày`, inline: true },
                    { name: '📅 Ngày tạo (Discord)', value: `<t:${Math.floor(createdAt/1000)}:D> (<t:${Math.floor(createdAt/1000)}:R>)` },
                    { name: '🏠 Ngày tham gia máy chủ', value: joinedAt ? `<t:${Math.floor(joinedAt/1000)}:D> (<t:${Math.floor(joinedAt/1000)}:R>)` : 'Không xác định (chưa vào server)' },
                    { name: '💰 Số dư hiện tại', value: `\`${uData.balance.toLocaleString()} xu\`` },
                    { name: '💸 Giao dịch (20 GD gần nhất)', value: `📤 Đã chuyển: ${totalGiveOut.toLocaleString()} xu\n📥 Đã nhận: ${totalGiveIn.toLocaleString()} xu` },
                    { name: '⚠️ Phân tích Clone', value: cloneWarning }
                )
                .setTimestamp();
                
            return interaction.reply({ embeds: [embed] });
        }

        if (commandName === 'addrole') {
            const targetUser = interaction.options.getUser('nguoi_dung');
            let targetRole = interaction.options.getRole('vai_tro');
            const tenVaiTro = interaction.options.getString('ten_vai_tro');
            if (!targetRole && tenVaiTro) {
                const q = tenVaiTro.trim().toLowerCase();
                targetRole = interaction.guild.roles.cache.find(r => r.name.toLowerCase() === q)
                          || interaction.guild.roles.cache.find(r => r.name.toLowerCase().includes(q));
                if (!targetRole) {
                    const sug = interaction.guild.roles.cache.filter(r => r.name.toLowerCase().includes(q)).map(r => `\`${r.name}\``).slice(0,5).join(', ');
                    return interaction.reply({ content: `❌ Không tìm thấy vai trò **"${tenVaiTro}"** trong server này.${sug ? `\n💡 Gợi ý: ${sug}` : ''}`, flags: MessageFlags.Ephemeral });
                }
            }
            if (!targetRole) return interaction.reply({ content: '❌ Vui lòng chọn **vai_tro** từ menu hoặc nhập **ten_vai_tro** bằng text.', flags: MessageFlags.Ephemeral });
            if (targetRole.position >= interaction.guild.members.me.roles.highest.position)
                return interaction.reply({ content: '❌ Bot không thể cấp vai trò này vì nó cao hơn hoặc bằng vai trò cao nhất của Bot.', flags: MessageFlags.Ephemeral });
            if (targetRole.position >= interaction.member.roles.highest.position && interaction.user.id !== interaction.guild.ownerId)
                return interaction.reply({ content: '❌ Bạn không thể cấp vai trò cao hơn hoặc bằng vai trò cao nhất của bạn.', flags: MessageFlags.Ephemeral });
            try {
                const member = await interaction.guild.members.fetch(targetUser.id);
                await member.roles.add(targetRole);
                return interaction.reply({ content: `✅ Đã thêm vai trò **${targetRole.name}** cho ${targetUser}.` });
            } catch (err) {
                console.error(err);
                return interaction.reply({ content: '❌ Có lỗi xảy ra, có thể do bot thiếu quyền `Manage Roles` hoặc lỗi API.', flags: MessageFlags.Ephemeral });
            }
        }
        
        if (commandName === 'removerole') {
            const targetUser = interaction.options.getUser('nguoi_dung');
            let targetRole = interaction.options.getRole('vai_tro');
            const tenVaiTro = interaction.options.getString('ten_vai_tro');
            if (!targetRole && tenVaiTro) {
                const q = tenVaiTro.trim().toLowerCase();
                targetRole = interaction.guild.roles.cache.find(r => r.name.toLowerCase() === q)
                          || interaction.guild.roles.cache.find(r => r.name.toLowerCase().includes(q));
                if (!targetRole) {
                    const sug = interaction.guild.roles.cache.filter(r => r.name.toLowerCase().includes(q)).map(r => `\`${r.name}\``).slice(0,5).join(', ');
                    return interaction.reply({ content: `❌ Không tìm thấy vai trò **"${tenVaiTro}"** trong server này.${sug ? `\n💡 Gợi ý: ${sug}` : ''}`, flags: MessageFlags.Ephemeral });
                }
            }
            if (!targetRole) return interaction.reply({ content: '❌ Vui lòng chọn **vai_tro** từ menu hoặc nhập **ten_vai_tro** bằng text.', flags: MessageFlags.Ephemeral });
            if (targetRole.position >= interaction.guild.members.me.roles.highest.position)
                return interaction.reply({ content: '❌ Bot không thể gỡ vai trò này vì nó cao hơn hoặc bằng vai trò cao nhất của Bot.', flags: MessageFlags.Ephemeral });
            if (targetRole.position >= interaction.member.roles.highest.position && interaction.user.id !== interaction.guild.ownerId)
                return interaction.reply({ content: '❌ Bạn không thể gỡ vai trò cao hơn hoặc bằng vai trò cao nhất của bạn.', flags: MessageFlags.Ephemeral });
            try {
                const member = await interaction.guild.members.fetch(targetUser.id);
                if (!member.roles.cache.has(targetRole.id))
                    return interaction.reply({ content: `⚠️ ${targetUser} hiện không có vai trò **${targetRole.name}**.`, flags: MessageFlags.Ephemeral });
                await member.roles.remove(targetRole);
                return interaction.reply({ content: `✅ Đã gỡ vai trò **${targetRole.name}** khỏi ${targetUser}.` });
            } catch (err) {
                console.error(err);
                return interaction.reply({ content: '❌ Có lỗi xảy ra, có thể do bot thiếu quyền `Manage Roles` hoặc lỗi API.', flags: MessageFlags.Ephemeral });
            }
        }

        if (commandName === 'broadcastupdate') {
            if (interaction.user.id !== OWNER_ID && !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
                return interaction.reply({ content: 'Chỉ Quản trị viên / Chủ Bot mới có quyền chạy lệnh này.', flags: 64 });
            }
            await interaction.deferReply({ flags: 64 });
            const force = interaction.options.getBoolean('force') || false;
            const res = await broadcastUpdateAnnouncement(force);
            return interaction.editReply({
                content: `Đã phát thông báo cập nhật ${res.version} thành công!\n- Kênh chính: <#${PRIMARY_UPDATE_CHANNEL_ID}>\n- Tổng số server đã gửi: ${res.sentCount}\n- Số server không thể gửi: ${res.failedCount}`
            });
        }

        if (commandName === 'setupsystem') {
            if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) return interaction.reply({ content: 'Bạn cần quyền Quản lý máy chủ.', flags: MessageFlags.Ephemeral });
            const channel = interaction.options.getChannel('kênh');
            if (!channel || channel.guildId !== guild.id || ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)) return interaction.reply({ content: 'Chọn kênh văn bản trong máy chủ này.', flags: MessageFlags.Ephemeral });
            const gConfig = getGuildConfig(interaction.guild.id);
            gConfig.systemChannelId = channel.id;
            gConfig.notificationChannelId = channel.id;
            saveConfig();
            return interaction.reply({ content: `✅ Đã cài đặt kênh ${channel} làm kênh nhận thông báo hệ thống từ Admin Bot.`, flags: 64 });
        }

        if (commandName === 'sendsystem') {
            if (interaction.user.id !== OWNER_ID) {
                return interaction.reply({ content: '❌ Lệnh này chỉ dành riêng cho Chủ Bot.', flags: 64 });
            }
            
            if (activeSystemEvent) {
                return interaction.reply({ content: '❌ Đang có một sự kiện liên server đang diễn ra! Hãy đợi sự kiện hiện tại kết thúc.', flags: 64 });
            }
            
            await interaction.deferReply({ flags: 64 });
            
            const noiDung = interaction.options.getString('nội_dung').replace(/\\n/g, '\n');
            const xuReward = interaction.options.getInteger('xu');
            const timeStr = interaction.options.getString('thời_gian');
            const numWinners = interaction.options.getInteger('số_người_thắng');
            const bannerUrl = interaction.options.getString('ảnh');
            
            // Parse thời gian
            const timeRegex = /(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/i;
            const timeMatch = timeStr.match(timeRegex);
            if (!timeMatch || (!timeMatch[1] && !timeMatch[2] && !timeMatch[3])) {
                return interaction.editReply({ content: '❌ Định dạng thời gian không hợp lệ! Vd: `10m`, `1h`, `2h30m`, `30s`' });
            }
            const hours = parseInt(timeMatch[1]) || 0;
            const minutes = parseInt(timeMatch[2]) || 0;
            const seconds = parseInt(timeMatch[3]) || 0;
            const durationMs = (hours * 3600 + minutes * 60 + seconds) * 1000;
            
            if (durationMs < 10000 || durationMs > 7 * 24 * 3600 * 1000) {
                return interaction.editReply({ content: '❌ Thời gian phải từ **10 giây** đến **7 ngày**!' });
            }
            
            const endTimestamp = Math.floor((Date.now() + durationMs) / 1000);
            
            const eventEmbed = new EmbedBuilder()
                .setTitle('🎉 SỰ KIỆN LIÊN SERVER')
                .setDescription(noiDung)
                .setColor('#FFD700')
                .addFields(
                    { name: '🏆 Phần thưởng', value: `**${xuReward.toLocaleString()} xu** / người thắng`, inline: true },
                    { name: '👥 Số người thắng', value: `**${numWinners}** người`, inline: true },
                    { name: '⏰ Kết thúc', value: `<t:${endTimestamp}:R> (<t:${endTimestamp}:F>)`, inline: false },
                    { name: '📊 Số người tham gia', value: '**0** người', inline: true }
                )
                .setFooter({ text: 'Bấm nút bên dưới để tham gia! | MIMI BOT Event System', iconURL: client.user.displayAvatarURL() })
                .setTimestamp();
            
            if (bannerUrl) eventEmbed.setImage(bannerUrl);
            
            const joinButton = new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId('sys_event_join')
                    .setLabel('🎉 Tham Gia Sự Kiện')
                    .setStyle(ButtonStyle.Success)
            );
            
            // Khởi tạo sự kiện
            activeSystemEvent = {
                participants: new Set(),
                xuReward,
                numWinners,
                endTimestamp,
                messages: [], // { guildId, channelId, messageId }
                noiDung,
                bannerUrl
            };
            
            let successCount = 0;
            let totalSetups = 0;
            
            for (const [guildId, gc] of Object.entries(config.guilds)) {
                if (gc.notificationChannelId || gc.systemChannelId) {
                    totalSetups++;
                    try {
                        const guild = await client.guilds.fetch(guildId).catch(() => null);
                        if (guild) {
                            const channel = await notificationChannel(guild, gc);
                            if (channel) {
                                const msg = await channel.send({ embeds: [eventEmbed], components: [joinButton] }).catch(() => null);
                                if (msg) {
                                    activeSystemEvent.messages.push({ guildId, channelId: channel.id, messageId: msg.id });
                                    successCount++;
                                }
                            }
                        }
                    } catch (e) { /* ignore */ }
                }
            }
            
            if (successCount === 0) {
                activeSystemEvent = null;
                return interaction.editReply({ content: '❌ Không gửi được sự kiện tới bất kỳ server nào. Kiểm tra lại kênh system.' });
            }
            
            // Đặt hẹn giờ tự động kết thúc
            setTimeout(async () => {
                try {
                    if (!activeSystemEvent) return;
                    const evt = activeSystemEvent;
                    const participantArray = [...evt.participants];
                    
                    // Random chọn người thắng
                    const winners = [];
                    const pool = [...participantArray];
                    const winCount = Math.min(evt.numWinners, pool.length);
                    for (let i = 0; i < winCount; i++) {
                        const idx = Math.floor(Math.random() * pool.length);
                        winners.push(pool.splice(idx, 1)[0]);
                    }
                    
                    // Cộng xu cho người thắng
                    for (const odId of winners) {
                        const ud = getUserData(odId);
                        ud.balance = (ud.balance || 0) + evt.xuReward;
                    }
                    if (winners.length > 0) saveEconomy();
                    
                    // Tạo embed kết quả
                    const resultEmbed = new EmbedBuilder()
                        .setTitle('🏆 KẾT QUẢ SỰ KIỆN LIÊN SERVER')
                        .setColor(winners.length > 0 ? '#00FF00' : '#FF0000')
                        .setDescription(evt.noiDung)
                        .addFields(
                            { name: '📊 Tổng người tham gia', value: `**${participantArray.length}** người`, inline: true },
                            { name: '🏆 Phần thưởng', value: `**${evt.xuReward.toLocaleString()} xu** / người`, inline: true },
                            { name: '🎊 Người thắng', value: winners.length > 0 ? winners.map((w, i) => `${i + 1}. <@${w}>`).join('\n') : '*Không có ai tham gia!*', inline: false }
                        )
                        .setFooter({ text: 'MIMI BOT Event System', iconURL: client.user.displayAvatarURL() })
                        .setTimestamp();
                    
                    if (evt.bannerUrl) resultEmbed.setImage(evt.bannerUrl);
                    
                    const disabledButton = new ActionRowBuilder().addComponents(
                        new ButtonBuilder()
                            .setCustomId('sys_event_ended')
                            .setLabel('⛔ Sự kiện đã kết thúc')
                            .setStyle(ButtonStyle.Secondary)
                            .setDisabled(true)
                    );
                    
                    // Gửi kết quả + edit embed gốc ở tất cả server
                    for (const m of evt.messages) {
                        try {
                            const guild = await client.guilds.fetch(m.guildId).catch(() => null);
                            if (!guild) continue;
                            const channel = guild.channels.cache.get(m.channelId) || await guild.channels.fetch(m.channelId).catch(() => null);
                            if (!channel) continue;
                            const originalMsg = await channel.messages.fetch(m.messageId).catch(() => null);
                            if (originalMsg) {
                                await originalMsg.edit({ embeds: [resultEmbed], components: [disabledButton] }).catch(() => null);
                            } else {
                                await channel.send({ embeds: [resultEmbed] }).catch(() => null);
                            }
                        } catch (e) { /* ignore */ }
                    }
                    
                    activeSystemEvent = null;
                } catch (err) {
                    console.error('❌ Lỗi kết thúc sự kiện liên server:', err);
                    activeSystemEvent = null;
                }
            }, durationMs);
            
            const timeDisplay = [];
            if (hours > 0) timeDisplay.push(`${hours} giờ`);
            if (minutes > 0) timeDisplay.push(`${minutes} phút`);
            if (seconds > 0) timeDisplay.push(`${seconds} giây`);
            
            return interaction.editReply({ content: `🎉 **Sự kiện Liên Server đã được tạo!**\n📢 Đã gửi tới **${successCount}/${totalSetups}** server.\n⏰ Tự động kết thúc sau **${timeDisplay.join(' ')}**.\n🏆 Phần thưởng: **${xuReward.toLocaleString()} xu** × **${numWinners}** người thắng.` });
        }

                if (commandName === 'confession') {
            return confessionService.publish(interaction, options.getString('che_do') || 'anonymous', options.getString('nội_dung'));
        }
if (commandName === 'afk') {
    const reason = interaction.options.getString('ly_do');
    
    if (!reason) {
        const modal = new ModalBuilder()
            .setCustomId('afk_modal')
            .setTitle('Cài đặt AFK');
            
        const reasonInput = new TextInputBuilder()
            .setCustomId('afk_reason')
            .setLabel('Lý do bạn AFK là gì?')
            .setStyle(TextInputStyle.Paragraph)
            .setRequired(true)
            .setPlaceholder('Vd: Đi ăn cơm, bận học...');
            
        modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
        return interaction.showModal(modal);
    } else {
        const userData = getUserData(interaction.user.id);
        userData.afk = {
            reason: reason,
            timestamp: Date.now()
        };
        saveEconomy();
        return interaction.reply({ content: `✅ Bạn đã bật chế độ treo máy (AFK).\n📝 **Lý do:** ${reason}\n*(Bot sẽ tự động thông báo khi có ai tag bạn. Nhắn 1 tin bất kỳ để tắt AFK)*` });
    }
}

if (commandName === 'setupticket') {
    return await setupTicket(interaction, {
        config: gConfig, saveConfig, botId: client.user.id,
        buildPanel: () => {
            const open = new ButtonBuilder().setCustomId('create_ticket_btn:Ticket').setLabel('Mở Ticket Mới').setStyle(ButtonStyle.Primary);
            const icon = emojiForKey('ticket');
            if (icon) open.setEmoji(icon);
            const link = new ButtonBuilder().setLabel('Cộng đồng hỗ trợ').setStyle(ButtonStyle.Link).setURL('https://discord.gg/gBUHY3qph2');
            const linkIcon = emojiForKey('link');
            if (linkIcon) link.setEmoji(linkIcon);
            const row = new ActionRowBuilder().addComponents(open, link);
            return buildStandardSetupPanel('ticket', { rows: [row], thumbnail: guild.iconURL({ size: 256 }) });
        }
    });
}

if (commandName === 'category') {
    return handleCategory(interaction, { config: gConfig, saveConfig, botId: client.user.id });
}

if (commandName === 'setupcategory') {

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const state = options.getString('trạng_thái');

    if (state === 'off') {

        gConfig.isCategorySetup = false; saveConfig();

        return interaction.editReply('❌ Đã **TẮT** Danh Mục.');

    }

    const oldChannel = gConfig.categoryChannelId
        ? await guild.channels.fetch(gConfig.categoryChannelId).catch(() => null) : null;
    if (oldChannel?.guildId === guild.id && oldChannel.type === ChannelType.GuildText) {
        gConfig.isCategorySetup = true; saveConfig();
        return interaction.editReply(`Đã bật lại ${oldChannel}. Dùng /category create để tạo bảng và /category add để thêm mục.`);
    }
    if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageChannels)) return interaction.editReply('Mimi cần quyền Quản lý kênh để tạo kênh danh mục.');
    const cat = await guild.channels.create({ name: 'DANH MỤC', type: ChannelType.GuildCategory });
    const chan = await guild.channels.create({ name: 'danh-muc', type: ChannelType.GuildText, parent: cat.id });
    gConfig.isCategorySetup = true;

    gConfig.categoryChannelId = chan.id;

    saveConfig();

    return interaction.editReply('✅ Đã **BẬT** Danh Mục và tạo kênh ' + chan.toString() + '. Dùng `/category create tieu_de:...` để tạo bảng; `/category add noi_dung:...` để thêm nội dung.');

}

if (commandName === 'setup') {
            try { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); } catch (e) { return; }
            if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) return interaction.editReply('Bạn cần quyền Quản lý máy chủ.');
            if (gConfig.isSetupCompleted === true) {
                try {
                    const added = await setupSafetyChannels(guild, gConfig, { botId: client.user.id, save: saveConfig });
                    return interaction.editReply(`Đã cập nhật hệ thống: nhận thông báo tại ${added.notices}, kênh bẫy tại ${added.trap}. Gửi tin trong kênh bẫy sẽ bị kick; quản trị viên và bot được miễn trừ.`);
                } catch (error) { return interaction.editReply(error.message); }
            }

            // Các id kênh được gán DẦN trong lúc tạo. Nếu một bước ném lỗi (thiếu quyền Quản lý kênh...),
            // phải trả các field này về giá trị cũ, nếu không saveConfig() của tính năng khác sẽ ghi
            // xuống đĩa trạng thái setup nửa vời (trỏ tới kênh chưa hề được tạo).
            const setupFields = [
                'welcomeChannelId', 'ticketCategoryId', 'ticketControlChannelId', 'ticketArchiveChannelId',
                'attendanceCategoryId', 'attendanceChannelId', 'logChannelId', 'weeklyReportChannelId', 'bannedWordsChannelId', 'confessionChannelId', 'pickRolesChannelId'
            ];
            const setupSnapshot = {};
            for (const field of setupFields) setupSnapshot[field] = gConfig[field];

            try {
                if (!gConfig.welcomeChannelId) {
                    let welcomeChan = guild.channels.cache.find(ch => ch.type === ChannelType.GuildText && ch.name.includes('welcome'));
                    if (!welcomeChan) {
                        try {
                            welcomeChan = await guild.channels.create({ name: '👋-welcome', type: ChannelType.GuildText });
                        } catch(e) {
                            return interaction.editReply({ content: '❌ [Lỗi] Bot không đủ quyền (Manage Channels) để tạo kênh Welcome.' });
                        }
                    }
                    gConfig.welcomeChannelId = welcomeChan.id;
                }

                // Ticket creation moved to /setupticket

                // Ticket send logic removed

                // Hệ thống chấm công đã được tách riêng sang /setupattendance

                // ── Kênh quản lý từ cấm (chỉ Admin thấy được) ──
                const adminOverwritesBanned = [
                    { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] }, 
                    { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageChannels] }
                ];
                let bannedWordsChan = guild.channels.cache.get(gConfig.bannedWordsChannelId) || guild.channels.cache.find(ch => ch.type === ChannelType.GuildText && ch.name.includes('quan-ly-tu-cam'));
                if (!bannedWordsChan) {
                    try {
                        bannedWordsChan = await guild.channels.create({ name: '📵-quản-lý-từ-cấm', type: ChannelType.GuildText, permissionOverwrites: adminOverwritesBanned });
                    } catch (e) {
                        return interaction.editReply('❌ [Lỗi] Thiếu quyền tạo kênh quản lý từ cấm.');
                    }
                }
                gConfig.bannedWordsChannelId = bannedWordsChan.id;
                // -- CONFESSION & PICK ROLES --
                let confChan = guild.channels.cache.get(gConfig.confessionChannelId) || guild.channels.cache.find(ch => ch.type === ChannelType.GuildText && ch.name.includes('confessions'));
                if (!confChan) confChan = await guild.channels.create({ name: '💌-confessions', type: ChannelType.GuildText });
                gConfig.confessionChannelId = confChan.id;
                await confessionService.ensureComposer(confChan, guild);

                let pickChan = guild.channels.cache.get(gConfig.pickRolesChannelId) || guild.channels.cache.find(ch => ch.type === ChannelType.GuildText && ch.name.includes('pick-roles'));
                if (!pickChan) pickChan = await guild.channels.create({ name: '🎭-pick-roles', type: ChannelType.GuildText });
                gConfig.pickRolesChannelId = pickChan.id;

                if (!gConfig.bannedWords) gConfig.bannedWords = [];
                const bannedWordsEmbed = new EmbedBuilder()
                    .setColor('#E67E22')
                    .setTitle('🚫 Quản Lý Từ Cấm')
                    .setDescription(
                        'Gõ trực tiếp vào kênh này để quản lý danh sách từ cấm (chỉ Admin có quyền **Manage Guild** dùng được):\n' +
                        '• Gõ 1 từ/cụm từ → **thêm** vào danh sách cấm.\n' +
                        '• Gõ `-từ` → **xóa** từ đó khỏi danh sách.\n' +
                        '• Gõ `list` → xem toàn bộ danh sách hiện tại.\n\n' +
                        'Bot quét **TẤT CẢ** kênh trong server, chỉ bắt **nguyên từ/cụm từ đúng dấu** (không phân biệt hoa/thường). Ví dụ cấm `cu` không bắt `cư`, `cứu` hay `cua`. Khi vi phạm, bot **xóa tin nhắn** và **Cảnh Cáo**.\n' +
                        'Cứ **5 lần Cảnh Cáo** → tự động **Mute** (1 phút → 1 giờ → 1 ngày → 3 ngày → 7 ngày qua 5 lần) → cứ **5 Mute** → **Kick** → cứ **5 Kick** → **Ban**.'
                    );
                await bannedWordsChan.send(embedToV2Payload(bannedWordsEmbed)).catch(() => null);

                // ── Kênh donate ĐÃ TÁCH khỏi /setup — dùng lệnh riêng /setupdonate để tạo/làm mới ──
                
                // Tạo category Thống Kê Máy Chủ và 3 channels
                try {
                    // Xóa các kênh thống kê cũ (chống spam)
                    const oldCategories = interaction.guild.channels.cache.filter(c => c.type === ChannelType.GuildCategory && c.name === '📊 THỐNG KÊ MÁY CHỦ');
                    for (const [, cat] of oldCategories) {
                        const children = interaction.guild.channels.cache.filter(c => c.parentId === cat.id);
                        for (const [, child] of children) {
                            await child.delete().catch(() => null);
                        }
                        await cat.delete().catch(() => null);
                    }

                    const statsCategory = await interaction.guild.channels.create({
                        name: '📊 THỐNG KÊ MÁY CHỦ',
                        type: ChannelType.GuildCategory
                    });
                    
                    await interaction.guild.members.fetch();
                    const memberCount = interaction.guild.members.cache.filter(m => !m.user.bot).size;
                    const botCount = interaction.guild.members.cache.filter(m => m.user.bot).size;
                    const totalCount = interaction.guild.memberCount;
                    
                    await interaction.guild.channels.create({
                        name: `Thành Viên: ${memberCount}`,
                        type: ChannelType.GuildVoice,
                        parent: statsCategory.id,
                        permissionOverwrites: [
                            { id: interaction.guild.roles.everyone.id, deny: [PermissionFlagsBits.Connect] }
                        ]
                    });
                    await interaction.guild.channels.create({
                        name: `Bot: ${botCount}`,
                        type: ChannelType.GuildVoice,
                        parent: statsCategory.id,
                        permissionOverwrites: [
                            { id: interaction.guild.roles.everyone.id, deny: [PermissionFlagsBits.Connect] }
                        ]
                    });
                    await interaction.guild.channels.create({
                        name: `Tổng: ${totalCount}`,
                        type: ChannelType.GuildVoice,
                        parent: statsCategory.id,
                        permissionOverwrites: [
                            { id: interaction.guild.roles.everyone.id, deny: [PermissionFlagsBits.Connect] }
                        ]
                    });
                } catch (e) {
                    console.error("Lỗi tạo kênh thống kê: ", e);
                }

                const safetyChannels = await setupSafetyChannels(guild, gConfig, { botId: client.user.id, save: saveConfig });
                gConfig.isSetupCompleted = true; saveConfig();
                await scanAndRescueTickets(guild, gConfig);

                return interaction.editReply({ content: `Đã khởi tạo hệ thống.\nThông báo Mimi: ${safetyChannels.notices}. Kênh bẫy: ${safetyChannels.trap}. Thành viên nhắn vào kênh bẫy sẽ bị kick; quản trị viên/bot được miễn trừ.\nDùng /setupverify, /setupticket, /setupattendance và /setupdonate để bật các tính năng riêng.` });
            } catch (err) {
                console.error(err);
                for (const field of setupFields) gConfig[field] = setupSnapshot[field];
                return interaction.editReply({
                    content: `❌ **Khởi tạo hệ thống thất bại:** \`${(err?.message || 'Không rõ lỗi').slice(0, 300)}\`\n> Hãy kiểm tra bot đã có quyền **Quản lý kênh** (Manage Channels) và **Xem kênh** chưa, rồi chạy lại \`/setup\`.`
                }).catch(() => null);
            }
        }

        if (commandName === 'addnutticket') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            let targetChannel = options.getChannel('kênh_gửi');
            if (!targetChannel) return interaction.editReply({ content: '❌ Kênh gửi không hợp lệ.' });

            if (!gConfig.ticketCategoryId) return interaction.editReply({ content: '❌ Vui lòng dùng `/setupticket bật` để khởi tạo hệ thống Ticket trước.' });

            let buttonSpecs;
            try {
                buttonSpecs = readButtonSpecs(options, MAX_BUTTONS_PER_INVOCATION);
            } catch (error) {
                return interaction.editReply({ content: `❌ ${error.message}` });
            }

            const targetMessageId = options.getString('tin_nhan_id')?.trim();
            if (targetMessageId) {
                if (!/^\d{17,20}$/.test(targetMessageId)) {
                    return interaction.editReply({ content: '❌ ID tin nhắn không hợp lệ. Hãy sao chép đúng Message ID của panel Ticket.' });
                }
                if (!buttonSpecs.length) {
                    return interaction.editReply({ content: '❌ Khi thêm nút vào tin nhắn cũ, bạn cần nhập ít nhất một nhóm Nút.' });
                }
                let targetMessage;
                try {
                    targetMessage = await targetChannel.messages.fetch(targetMessageId);
                } catch (error) {
                    return interaction.editReply({ content: '❌ Không tìm thấy tin nhắn trong kênh đã chọn hoặc bot không có quyền đọc lịch sử.' });
                }
                try {
                    const payload = buildAppendPayload(targetMessage, buttonSpecs, {
                        botId: client.user.id,
                        channelId: targetChannel.id,
                        guildId: guild.id,
                        emojiForKey
                    });
                    await targetMessage.edit(payload);
                    return interaction.editReply({ content: `✅ Đã thêm ${buttonSpecs.length} nút vào panel Ticket \`${targetMessageId}\` tại ${targetChannel}. Có thể bổ sung tiếp tới tối đa 25 nút/tin nhắn (mỗi lần gọi tối đa 5 nút).` });
                } catch (error) {
                    return interaction.editReply({ content: `❌ Không thể thêm nút: ${error.message}` });
                }
            }

            const title = options.getString('tiêu_đề') || '📩 Hệ Thống Hỗ Trợ & Báo Lỗi';
            const rawDescription = options.getString('nội_dung') || 'Nhấn nút phía dưới để gửi Form yêu cầu hỗ trợ đến admin.';
            
            const thumbAttachment = options.getAttachment('hình_nhỏ');
            const thumbUrl = thumbAttachment ? thumbAttachment.url : (guild.iconURL({ dynamic: true, size: 256 }) || null);
            
            const imageAttachment = options.getAttachment('hình_lớn');
            const imageUrl = imageAttachment ? imageAttachment.url : null;

            const ticketEmbed = new EmbedBuilder()
                .setColor('#5865F2')
                .setTitle(title)
                .setDescription(rawDescription.replace(/\\n/g, '\n'));
                
            if (thumbUrl) ticketEmbed.setThumbnail(thumbUrl);
            if (imageUrl) ticketEmbed.setImage(imageUrl);
            // Giữ custom ID cũ cho panel mặc định để các tin đã lưu/nhận diện
            // sau restart vẫn tương thích với create_ticket_btn:Ticket.
            const specs = buttonSpecs.length ? buttonSpecs : [{ type: 'ticket', label: 'Mở Ticket Mới', color: 'Primary', customId: 'create_ticket_btn:Ticket', url: null }];
            const rows = buildRows(specs, { emojiForKey });
            await targetChannel.send(embedToV2Payload(ticketEmbed, { components: rows, mimiUi: { preserve: true } }));
            return interaction.editReply({ content: `✅ Đã gửi bảng Ticket mới tới ${targetChannel} với ${specs.length} nút. Muốn bổ sung, chạy lại lệnh và điền \`tin_nhan_id\` của tin vừa gửi.` });
        }

        // ==========================================
        // 🎵 LỆNH: NGHE NHẠC TỪ YOUTUBE
        // ==========================================
        if (commandName === 'join') {
            await interaction.deferReply();
            if (!isMusicReady()) {
                return interaction.editReply({ content: '❌ Bot chưa được cài đủ thư viện nghe nhạc.' });
            }

            const voiceChannel = member.voice?.channel;
            if (!voiceChannel) return interaction.editReply({ content: '❌ Bạn cần vào một kênh thoại trước khi dùng lệnh này.' });

            const botPerms = voiceChannel.permissionsFor(guild.members.me);
            if (!botPerms?.has(PermissionFlagsBits.Connect) || !botPerms?.has(PermissionFlagsBits.Speak)) {
                return interaction.editReply({ content: '❌ Bot không có quyền **Kết nối** hoặc **Nói** trong kênh thoại này.' });
            }

            const { mq, error } = await getOrCreateMusicQueue(guild, voiceChannel, interaction.channel);
            if (error) return interaction.editReply({ content: error });

            if (mq.emptyChannelTimeout) {
                clearTimeout(mq.emptyChannelTimeout);
                mq.emptyChannelTimeout = null;
            }

            // Nếu bot đang có bài phát, gửi lại bảng điều khiển tương tác
            if (mq.current) {
                await interaction.deleteReply().catch(() => null);
                const panelMsg = await interaction.channel.send(buildMusicPayload(mq)).catch(() => null);
                if (panelMsg) mq.nowPlayingMessage = panelMsg;
                return;
            }

            return interaction.editReply({ content: `🔊 Bot đã tham gia kênh thoại **${voiceChannel.name}**! Sẵn sàng phát nhạc.` });
        }

        if (commandName === 'nowplaying') {
            await interaction.deferReply();
            const mq = musicQueues.get(guild.id);
            if (!mq || !mq.current) {
                return interaction.editReply({ content: '❌ Hiện không có bài hát nào đang phát.' });
            }
            await interaction.deleteReply().catch(() => null);
            const panelMsg = await interaction.channel.send(buildMusicPayload(mq)).catch(() => null);
            if (panelMsg) mq.nowPlayingMessage = panelMsg;
            return;
        }

        if (commandName === 'leave') {
            await interaction.deferReply();
            const mq = musicQueues.get(guild.id);
            const conn = voiceLib.getVoiceConnection(guild.id);
            if (!mq && !conn) {
                return interaction.editReply({ content: '❌ Bot hiện không ở trong kênh thoại nào trên server.' });
            }
            const isManager = member.permissions?.has(PermissionFlagsBits.ManageGuild) || member.permissions?.has(PermissionFlagsBits.Administrator);
            const activeVoiceId = mq?.voiceChannelId || conn?.joinConfig?.channelId;
            if ((!isManager && member.voice?.channel?.id !== activeVoiceId) || !canControlMusic(guild.id, member, mq)) {
                return interaction.editReply({ content: '❌ Chỉ DJ, người mở phiên nhạc trong cùng kênh thoại hoặc quản trị viên được dừng nhạc.' });
            }
            stopAndLeaveVoice(guild.id);
            return interaction.editReply({ content: '👋 Đã ngắt kết nối và rời khỏi kênh thoại theo yêu cầu!' });
        }
        // ==========================================
        // 🔑 LỆNH: ANTI-RAID
        // ==========================================
        if (commandName === 'antiraid') {
            await interaction.deferReply();
            const sub = options.getSubcommand();
            if (sub === 'trangthai') {
                const embed = new EmbedBuilder()
                    .setColor('#00D2D3')
                    .setTitle(`🛡️ TRẠNG THÁI HỆ THỐNG ANTI-RAID: ${guild.name}`)
                    .setDescription('Hệ thống lá chắn bảo mật đang hoạt động liên tục 24/7:')
                    .addFields(
                        { name: '⚡ Anti-Nuke Kênh & Role', value: '🟢 **Kích hoạt (0.1s)** — Tự động tước quyền khi xóa > 3 kênh/role trong 10s', inline: false },
                        { name: '🤖 Chống Bot Lạ Xâm Nhập', value: '🟢 **Kích hoạt** — Tự động kick bot lạ không có phép từ Owner', inline: false },
                        { name: '👥 Chống Mass-Join & Clone Raid', value: '🟢 **Kích hoạt** — Tự động lọc tài khoản mới tạo khi bị dội người vào', inline: false },
                        { name: '🛑 Chống Spam Webhook & @everyone', value: '🟢 **Kích hoạt** — Tự động xóa tin nhắn và timeout kẻ spam', inline: false }
                    )
                    .setTimestamp();
                return interaction.editReply({ embeds: [embed] });
            }

            if (sub === 'lockdown') {
                const mode = options.getString('chế_độ');
                const isEnable = mode === 'on';
                const res = await antiRaid.triggerLockdown(guild, isEnable, member);

                if (!res.ok) return interaction.editReply({ content: `❌ Lỗi: ${res.error}` });

                const embed = new EmbedBuilder()
                    .setColor(isEnable ? '#FF3366' : '#2ECC71')
                    .setTitle(isEnable ? '🔒 ĐÃ BẬT KHÓA KHẨN CẤP (EMERGENCY LOCKDOWN)' : '🔓 ĐÃ MỞ KHÓA MÁY CHỦ')
                    .setDescription(
                        isEnable
                            ? `⚠️ Toàn bộ **${res.channelCount} kênh chat** đã được đóng băng thành viên không thể gửi tin nhắn để ngăn chặn cuộc tấn công!\n\nGõ \`/antiraid lockdown chế_độ: Mở Khóa Server\` khi tình hình an toàn.`
                            : `✅ Toàn bộ **${res.channelCount} kênh chat** đã được mở khóa bình thường cho mọi người trò chuyện.`
                    )
                    .setTimestamp();
                return interaction.editReply({ embeds: [embed] });
            }
            if (sub === 'toggle') {
                const isOwner = user.id === '1143387904064888942' || user.id === '1138315103821889566' || user.id === guild.ownerId;
                if (!isOwner && !member.permissions.has(PermissionFlagsBits.Administrator)) {
                    return interaction.editReply({ content: '❌ Chỉ Quản trị viên / Owner mới có quyền Bật/Tắt Anti-Raid.' });
                }
                const gConfig = getGuildConfig(guild.id);
                gConfig.antiRaidEnabled = !(gConfig.antiRaidEnabled !== false);
                saveConfig();
                return interaction.editReply({ content: gConfig.antiRaidEnabled ? '✅ Đã **BẬT** hệ thống Anti-Raid cho máy chủ này!' : '⚠️ Đã **TẮT** hệ thống Anti-Raid cho máy chủ này.' });
            }
        }

        if (commandName === 'play') {
            await interaction.deferReply();

            if (!isMusicReady()) {
                return interaction.editReply({ content: '❌ Bot chưa được cài đủ thư viện nghe nhạc.\nAdmin vui lòng chạy trên máy chủ bot:\n`npm install @discordjs/voice yt-dlp-exec libsodium-wrappers`\n**và** cài binary `yt-dlp` (xem https://github.com/yt-dlp/yt-dlp#installation), sau đó khởi động lại bot.' });
            }

            const voiceChannel = member.voice?.channel;
            if (!voiceChannel) return interaction.editReply({ content: '❌ Bạn cần vào một kênh thoại trước khi dùng lệnh này.' });

            const botPerms = voiceChannel.permissionsFor(guild.members.me);
            if (!botPerms?.has(PermissionFlagsBits.Connect) || !botPerms?.has(PermissionFlagsBits.Speak)) {
                return interaction.editReply({ content: '❌ Bot không có quyền **Kết nối** hoặc **Nói** trong kênh thoại này.' });
            }

            const query = options.getString('từ_khóa');
            // Mặc định Tự động: thử YouTube trước, YouTube chặn/lỗi thì phát cùng bài từ SoundCloud.
            const source = options.getString('nguồn') || 'auto';
            let track, request;
            try {
                request = await resolveMusicRequest(query, source);
                track = request?.tracks[0]; // YouTube, Spotify, SoundCloud, Bandcamp, Twitch, Vimeo, link...
            } catch (err) {
                const safe = classifyMusicSourceError(err);
                console.error('❌ [Music] Lỗi tìm kiếm:', safe.code);
                const msg = ['RATE_LIMITED', 'YOUTUBE_BOT_CHECK', 'YOUTUBE_BUSY'].includes(safe.code)
                    ? safe.message
                    : err.code === 'RESTRICTED_VIDEO'
                    ? '🔞 Video này đang **riêng tư** hoặc **bị giới hạn độ tuổi**, bot không thể phát. Vui lòng thử link/từ khóa khác.'
                    : err.code === 'SPOTIFY_RESOLVE_FAILED'
                    ? '❌ Không lấy được thông tin bài hát từ link Spotify này. Hãy thử dán tên bài hoặc link YouTube.'
                    : '❌ Không thể tìm bài hát này (link có thể bị lỗi, riêng tư hoặc bị chặn độ tuổi).';
                return interaction.editReply({ content: msg });
            }
            if (!track) return interaction.editReply({ content: `❌ Không tìm thấy kết quả nào phát được cho **"${query}"** (các kết quả gần nhất có thể đều riêng tư hoặc bị giới hạn độ tuổi).` });
            for (const item of request.tracks) item.requestedBy = user.username;

            const { mq, error } = await getOrCreateMusicQueue(guild, voiceChannel, interaction.channel);
            if (error) return interaction.editReply({ content: error });

            if (!mq.ownerId) mq.ownerId = user.id; // Người mở panel = người thao tác được các nút
            if (mq.queue.length + request.tracks.length > MAX_MUSIC_QUEUE) return interaction.editReply({ content: `Hàng đợi tối đa ${MAX_MUSIC_QUEUE} bài. Hãy bớt bài trước khi thêm playlist.` });
            mq.queue.push(...request.tracks);

            // mq.starting: lượt /play khác vừa quyết định phát ngay và đang chờ gửi tin nhắn -> chỉ xếp
            // hàng đợi, nếu không cả hai lượt cùng gọi playNextTrack và bài của lượt trước bị ghi đè (mất bài).
            if (mq.current || mq.starting) {
                persistSession(guild.id); // lưu hàng đợi mới để khôi phục đúng sau restart
                return interaction.editReply({ content: `✅ Đã thêm vào hàng đợi: **${request.tracks.length > 1 ? `${request.title} · ${request.tracks.length} bài${request.limited ? ' (tối đa 50 bài/lượt)' : ''}` : track.title}** (vị trí #${mq.queue.length})` });
            } else {
                mq.starting = true;
                // Tin defer (deferReply) KHÔNG mang cờ IsComponentsV2 nên không edit thành V2 được.
                // Vì vậy panel "Đang phát" đi qua tin nhắn kênh (như bản prefix), rồi xóa tin defer.
                await interaction.deleteReply().catch(() => null);
                const statusMsg = await interaction.channel.send(buildMusicNoticePayload('Đang tải bài hát', `**${request.tracks.length > 1 ? `${request.title} · ${request.tracks.length} bài${request.limited ? ' (tối đa 50 bài/lượt)' : ''}` : track.title}**...`)).catch(() => null);
                if (statusMsg) mq.nowPlayingMessage = statusMsg;
                await playNextTrack(guild.id);
            }
        }

        if (commandName === 'sek') {
            const mq = musicQueues.get(guild.id);
            // Chỉ người có quyền điều khiển (DJ/admin/người mở panel) và đang cùng kênh thoại mới được tua
            if (!mq || !mq.current) {
                return interaction.reply(buildMusicNoticeEphemeral('Không có bài nào đang phát', 'Hãy phát một bài trước khi dùng lệnh tua.'));
            }
            if (member.voice?.channel?.id !== mq.voiceChannelId) {
                return interaction.reply(buildMusicNoticeEphemeral('Không thể tua', 'Bạn cần **ở cùng kênh thoại** với bot để tua bài.'));
            }
            // Quyền tua giống các nút trên panel (DJ role / quản trị viên / người mở panel).
            if (!canControlMusic(guild.id, member, mq)) {
                return interaction.reply(buildMusicNoticeEphemeral(
                    'Bạn không có quyền tua',
                    'Chỉ **DJ**, quản trị viên hoặc **người mở panel** mới được tua bài.',
                    0xF1C40F
                ));
            }
            const raw = options.getString('thời_điểm');
            const targetSec = parseTimeToSeconds(raw);
            if (targetSec == null) {
                return interaction.reply(buildMusicNoticeEphemeral('Định dạng thời gian không hợp lệ', 'Ví dụ hợp lệ: `90`, `1:30`, `1m30s`, `2m`.'));
            }
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const res = await sekCurrentTrack(guild.id, targetSec);
            if (!res.ok) return interaction.editReply({ content: res.error });
            return interaction.editReply({ content: `⏩ Đã tua tới **${formatDuration(targetSec)}**.` });
        }

        if (commandName === 'yeuthich') {
            const favorites = musicStore.getFavorites(user.id);
            return interaction.reply(buildFavoritesPayload(favorites));
        }

        if (commandName === 'album') {
            const sub = options.getSubcommand();

            if (sub === 'xem') {
                const name = options.getString('tên');
                if (name) {
                    const album = musicStore.getAlbum(user.id, name);
                    if (!album) return interaction.reply(buildMusicNoticeEphemeral('Không tìm thấy album', `Bạn chưa có album tên **${name}**. Xem danh sách bằng \`/album xem\`.`));
                    return interaction.reply(buildAlbumDetailPayload(name, album));
                }
                const names = musicStore.getAlbumNames(user.id);
                return interaction.reply({
                    embeds: [buildAlbumListContainer(names, (n) => (musicStore.getAlbum(user.id, n) || []).length)], flags: MessageFlags.Ephemeral
                });
            }

            if (sub === 'tao') {
                const res = musicStore.createAlbum(user.id, options.getString('tên'));
                if (!res.ok) {
                    return interaction.reply(buildMusicNoticeEphemeral('Không tạo được album', albumCreateErrorText(res.reason), 0xF1C40F));
                }
                return interaction.reply(buildMusicNoticeEphemeral('Đã tạo album', `Album **${res.name}** đã sẵn sàng. Thêm bài bằng \`/album them tên:${res.name}\` khi đang nghe nhạc.`, 0x57F287));
            }

            if (sub === 'them') {
                const name = options.getString('tên');
                const mq = musicQueues.get(guild.id);
                if (!mq || !mq.current) return interaction.reply(buildMusicNoticeEphemeral('Không có bài đang phát', 'Hãy phát một bài trước, rồi mới thêm vào album.'));
                const res = musicStore.addToAlbum(user.id, name, mq.current);
                if (!res.ok) {
                    const msg = res.reason === 'no_album'
                        ? `Bạn chưa có album tên **${name}**. Tạo bằng \`/album tao\` trước.`
                        : albumAddErrorText(res.reason, name);
                    return interaction.reply(buildMusicNoticeEphemeral('Không thêm được', msg, 0xF1C40F));
                }
                return interaction.reply(buildMusicNoticeEphemeral('Đã thêm vào album', `**${mq.current.title}** đã được lưu vào album **${name}**.`, 0x57F287));
            }

            if (sub === 'phat') {
                const name = options.getString('tên');
                const album = musicStore.getAlbum(user.id, name);
                if (!album) return interaction.reply(buildMusicNoticeEphemeral('Không tìm thấy album', `Bạn chưa có album tên **${name}**.`));
                const voiceChannel = member.voice?.channel;
                if (!voiceChannel) return interaction.reply(buildMusicNoticeEphemeral('Bạn chưa vào kênh thoại', 'Hãy vào một kênh thoại trước khi phát album.'));
                await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                const res = await enqueueAlbum(guild, voiceChannel, interaction.channel, album, user.id);
                if (!res.ok) return interaction.editReply({ content: res.error });
                return interaction.editReply({
                    content: res.playing
                        ? `▶ Đang phát album **${name}** (**${res.count}** bài). Bắt đầu: **${res.playing}**.`
                        : `✅ Đã thêm **${res.count}** bài từ album **${name}** vào hàng đợi.`
                });
            }

            if (sub === 'xoa') {
                const name = options.getString('tên');
                const ok = musicStore.deleteAlbum(user.id, name);
                if (!ok) return interaction.reply(buildMusicNoticeEphemeral('Không tìm thấy album', `Bạn chưa có album tên **${name}**.`, 0xF1C40F));
                return interaction.reply(buildMusicNoticeEphemeral('Đã xóa album', `Album **${name}** đã được xóa khỏi thư viện của bạn.`, 0x99AAB5));
            }
        }

        if (commandName === 'dj') {
            const sub = options.getSubcommand();
            const cfg = musicStore.getGuildConfig(guild.id);

            if (sub === 'xem') {
                const djText = cfg.djRoleId ? `<@&${cfg.djRoleId}>` : '*chưa đặt* (chỉ người mở panel điều khiển)';
                const volText = `${Math.round((cfg.defaultVolume ?? 1) * 100)}%`;
                return interaction.reply(buildMusicNoticeEphemeral(
                    'Cấu hình nhạc của server',
                    `**DJ role:** ${djText}\n**Âm lượng mặc định:** \`${volText}\`\n\n-# Đổi bằng \`/dj role\` và \`/dj amluong\`.`,
                    0x5865F2
                ));
            }

            if (sub === 'role') {
                const role = options.getRole('vai_trò');
                musicStore.setGuildConfig(guild.id, { djRoleId: role ? role.id : null });
                return interaction.reply(buildMusicNoticeEphemeral(
                    role ? 'Đã đặt DJ role' : 'Đã gỡ DJ role',
                    role
                        ? `Từ giờ chỉ <@&${role.id}>, quản trị viên và người mở panel mới điều khiển được nhạc.`
                        : 'Đã gỡ DJ role. Quyền điều khiển trở về **chỉ người mở panel**.',
                    0x57F287
                ));
            }

            if (sub === 'amluong') {
                const pct = options.getInteger('phần_trăm');
                const vol = Math.max(0, Math.min(1.5, pct / 100));
                musicStore.setGuildConfig(guild.id, { defaultVolume: vol });
                return interaction.reply(buildMusicNoticeEphemeral('Đã đặt âm lượng mặc định', `Các bài phát mới sẽ bắt đầu ở **${pct}%**.`, 0x57F287));
            }
        }

        if (commandName === 'loibaihat') {
            const queryName = options.getString('tên_bài');
            const mq = musicQueues.get(guild.id);
            // Xác định track cần tra lời: ưu tiên tên người dùng nhập, ngược lại bài đang phát.
            let seedTrack;
            if (queryName) seedTrack = { title: queryName, duration: 0 };
            else if (mq && mq.current) seedTrack = mq.current;
            else {
                return interaction.reply(buildMusicNoticeEphemeral('Không có bài để tra lời', 'Hãy phát một bài trước, hoặc dùng `/loibaihat tên_bài:<tên>` để tìm.', 0xF1C40F));
            }
            await interaction.deferReply();
            const lyr = await fetchLyrics(seedTrack);
            if (!lyr || (!lyr.plain && !lyr.synced)) {
                return interaction.editReply(buildMusicNoticeEphemeral(
                    'Không tìm thấy lời',
                    `Không tìm được lời cho **${seedTrack.title}**.\n> Thử lại với tên chuẩn hơn: \`/loibaihat tên_bài:tên nghệ sĩ - tên bài\`.`,
                    0xF1C40F
                )).catch(() => null);
            }
            const heading = `${lyr.artistName ? lyr.artistName + ' — ' : ''}${lyr.trackName}`;
            return interaction.editReply(buildLyricsPayload(heading, lyr.plain || lyr.synced, 'Nguồn: lrclib.net')).catch(() => null);
        }

        if (commandName === 'queue') {
            // defer NGAY để không bao giờ lỡ cửa sổ ack 3 giây (tránh "Ứng dụng không phản hồi" khi
            // event loop đang bận — VD lúc đang xử lý lỗi/tải nhạc).
            await interaction.deferReply({ flags: MessageFlags.Ephemeral }).catch(() => null);
            const mq = musicQueues.get(guild.id);
            if (!mq || (!mq.current && mq.queue.length === 0)) {
                return interaction.editReply({
                    embeds: [buildMusicNoticeContainer('Hàng đợi trống', 'Hiện **không có bài hát nào** trong hàng đợi.')]
                }).catch(() => null);
            }
            const body =
                (mq.current ? `**Đang phát:** [${mq.current.title}](${mq.current.url})\n\n` : '') +
                `**Tiếp theo:**\n${buildQueueListText(mq)}`;
            return interaction.editReply({
                embeds: [buildMusicNoticeContainer('Hàng đợi nhạc', body)], components: buildQueueRemoveRow(mq)
            }).catch(() => null);
        }

        if (commandName === 'autoplay') {
            const mq = musicQueues.get(guild.id);
            if (!mq) return interaction.reply({ embeds: [buildMusicNoticeContainer('Chưa có nhạc', 'Hãy phát nhạc trước khi bật autoplay.', 0xF1C40F)], flags: MessageFlags.Ephemeral });
            const voiceChannel = member.voice?.channel;
            const botVoiceChannelId = guild.members.me?.voice?.channelId;
            if (!voiceChannel || (botVoiceChannelId && voiceChannel.id !== botVoiceChannelId)) {
                return interaction.reply({ embeds: [buildMusicNoticeContainer('Sai kênh thoại', 'Bạn phải ở cùng kênh thoại với bot.', 0xE74C3C)], flags: MessageFlags.Ephemeral });
            }
            if (!canControlMusic(guild.id, member, mq)) {
                return interaction.reply({ embeds: [buildMusicNoticeContainer('Không có quyền', 'Chỉ DJ, Quản trị viên hoặc người mở panel mới được bật/tắt Autoplay.', 0xE74C3C)], flags: MessageFlags.Ephemeral });
            }
            mq.autoplay = !mq.autoplay;
            if (mq.autoplay && !mq.lastSeed && mq.current) mq.lastSeed = mq.current;
            persistSession(guild.id);
            if (mq.nowPlayingMessage) refreshMusicPanel(mq).catch(() => null);
            return interaction.reply({ embeds: [buildMusicNoticeContainer(
                mq.autoplay ? 'Đã bật Autoplay' : 'Đã tắt Autoplay',
                mq.autoplay ? 'Bot sẽ tự động chọn bài liên quan khi hết hàng đợi.' : 'Bot sẽ dừng lại khi hết bài trong hàng đợi.',
                mq.autoplay ? 0x2ECC71 : 0xE74C3C
            )], flags: MessageFlags.Ephemeral });
        }

        if (commandName === '247') {
            const mq = musicQueues.get(guild.id);
            if (!mq) return interaction.reply({ embeds: [buildMusicNoticeContainer('Chưa có nhạc', 'Hãy phát nhạc trước khi bật 24/7.', 0xF1C40F)], flags: MessageFlags.Ephemeral });
            const voiceChannel = member.voice?.channel;
            const botVoiceChannelId = guild.members.me?.voice?.channelId;
            if (!voiceChannel || (botVoiceChannelId && voiceChannel.id !== botVoiceChannelId)) {
                return interaction.reply({ embeds: [buildMusicNoticeContainer('Sai kênh thoại', 'Bạn phải ở cùng kênh thoại với bot.', 0xE74C3C)], flags: MessageFlags.Ephemeral });
            }
            if (!canControlMusic(guild.id, member, mq)) {
                return interaction.reply({ embeds: [buildMusicNoticeContainer('Không có quyền', 'Chỉ DJ, Quản trị viên hoặc người mở panel mới được bật/tắt chế độ 24/7.', 0xE74C3C)], flags: MessageFlags.Ephemeral });
            }
            mq.stay247 = !mq.stay247;
            persistSession(guild.id);
            if (mq.nowPlayingMessage) refreshMusicPanel(mq).catch(() => null);
            return interaction.reply({ embeds: [buildMusicNoticeContainer(
                mq.stay247 ? 'Đã bật chế độ 24/7' : 'Đã tắt chế độ 24/7',
                mq.stay247 ? 'Bot sẽ ở lại kênh thoại kể cả khi hết nhạc hoặc không có ai.' : 'Bot sẽ rời đi khi không hoạt động.',
                mq.stay247 ? 0x2ECC71 : 0xE74C3C
            )], flags: MessageFlags.Ephemeral });
        }

        
if (commandName === 'changelog') {
            if (interaction.user.id !== OWNER_ID && !member.permissions.has(PermissionFlagsBits.Administrator)) {
                return interaction.reply({ content: 'Lệnh này chỉ dành cho Developer / Admin!', flags: MessageFlags.Ephemeral });
            }
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const targetChannel = await notificationChannel(guild, gConfig);
            if (!targetChannel) return interaction.editReply('Chưa có kênh thông báo hợp lệ. Dùng /setup hoặc /setupsystem để tạo/chọn kênh.');

            try {
                const payload = buildComponentsV2Announcement();
                const sentMsg = await targetChannel.send(payload);
                if (targetChannel.type === ChannelType.GuildAnnouncement && sentMsg.crosspost) {
                    await sentMsg.crosspost().catch(() => null);
                }
                return interaction.editReply(`Đã gửi thông báo cập nhật vào ${targetChannel}.`);
            } catch (err) {
                console.error('[changelog]', err.message);
                return interaction.editReply(`Lỗi gửi thông báo: ${err.message}`);
            }
        }
    }

    // ==========================================
    // KHỐI 2: XỬ LÝ SỰ KIỆN KHI BẤM NÚT (BUTTON)
    // ==========================================
    // ==========================================
    // ❤️ HANDLER SELECT MENU: PHÁT 1 BÀI TỪ ALBUM YÊU THÍCH
    // ==========================================
    if (interaction.isStringSelectMenu() && interaction.customId === 'music_fav_play_select') {
        const voiceChannel = member.voice?.channel;
        if (!voiceChannel) {
            return interaction.reply(buildMusicNoticeEphemeral('Bạn chưa vào kênh thoại', 'Hãy vào một kênh thoại trước khi phát bài yêu thích.'));
        }
        const favorites = musicStore.getFavorites(user.id);
        const selectedTrack = favorites.find(track => libraryTrackKey(track) === interaction.values[0]);
        if (!selectedTrack) {
            return interaction.reply(buildMusicNoticeEphemeral('Bài không còn trong album', 'Danh sách yêu thích có thể đã thay đổi. Hãy mở lại `/yeuthich`.'));
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const res = await enqueueKnownTrack(guild, voiceChannel, interaction.channel, selectedTrack, user.id);
        if (!res.ok) return interaction.editReply({ content: res.error });
        return interaction.editReply({
            content: res.queued
                ? `✅ Đã thêm **${res.title}** vào hàng đợi (vị trí #${res.position}).`
                : `▶ Đang phát **${res.title}** từ album yêu thích của bạn.`
        });
    }

    // ==========================================
    // 📁 HANDLER SELECT MENU: PHÁT 1 BÀI TỪ ALBUM CÁ NHÂN
    // ==========================================
    if (interaction.isStringSelectMenu() && interaction.customId.startsWith('music_album_play_select:')) {
        const wantedKey = interaction.customId.slice('music_album_play_select:'.length);
        const albumName = musicStore.getAlbumNames(user.id).find(n => albumKey(n) === wantedKey) || null;
        const voiceChannel = member.voice?.channel;
        if (!voiceChannel) {
            return interaction.reply(buildMusicNoticeEphemeral('Bạn chưa vào kênh thoại', 'Hãy vào một kênh thoại trước khi phát bài trong album.'));
        }
        const album = albumName ? musicStore.getAlbum(user.id, albumName) : null;
        const selectedTrack = album?.find(track => libraryTrackKey(track) === interaction.values[0]);
        if (!selectedTrack) {
            return interaction.reply(buildMusicNoticeEphemeral('Bài không còn trong album', 'Album có thể đã thay đổi. Hãy mở lại `/album xem`.'));
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const res = await enqueueKnownTrack(guild, voiceChannel, interaction.channel, selectedTrack, user.id);
        if (!res.ok) return interaction.editReply({ content: res.error });
        return interaction.editReply({
            content: res.queued
                ? `✅ Đã thêm **${res.title}** vào hàng đợi (vị trí #${res.position}).`
                : `▶ Đang phát **${res.title}** từ album **${albumName}**.`
        });
    }

    // ==========================================
    // 🎵 HANDLER SELECT MENU: XOÁ BÀI KHỎI HÀNG ĐỢI NHẠC
    // ==========================================
    if (interaction.isStringSelectMenu() && interaction.customId === 'music_queue_remove_select') {
        const mq = musicQueues.get(guild.id);
        if (!mq) return interaction.update(buildMusicNoticePayload('Không có nhạc đang phát', 'Hàng đợi đã bị xóa hoặc bot đã rời kênh.', 0x99AAB5)).catch(() => null);

        const voiceChannel = member.voice?.channel;
        if (!voiceChannel || voiceChannel.id !== mq.voiceChannelId) {
            return interaction.reply(buildOwnershipRejectPayload('Sai kênh thoại', 'Bạn cần **ở cùng kênh thoại với bot** để xoá bài khỏi hàng đợi.'));
        }

        // Dùng cùng quyền DJ/quản trị/owner như các nút điều khiển nhạc.
        if (!canControlMusic(guild.id, member, mq)) {
            return interaction.reply(buildOwnershipRejectPayload(
                'Bạn không có quyền',
                'Chỉ **DJ**, quản trị viên hoặc người mở panel mới được xoá bài khỏi hàng đợi.'
            ));
        }

        // Vị trí lúc render có thể đã lệch (bài đầu hàng đợi được lấy ra phát, lặp đẩy bài vào cuối,
        // người khác thêm/xoá) -> tìm lại theo url, chỉ giữ vị trí cũ khi bài ở đó vẫn đúng là bài đã chọn.
        const rawValue = interaction.values[0] || '';
        const sepAt = rawValue.indexOf('|');
        const pickedPos = parseInt(sepAt === -1 ? rawValue : rawValue.slice(0, sepAt), 10);
        const pickedKey = sepAt === -1 ? '' : rawValue.slice(sepAt + 1);
        let idx;
        if (pickedKey) {
            idx = (!isNaN(pickedPos) && mq.queue[pickedPos] && queueTrackKey(mq.queue[pickedPos]) === pickedKey)
                ? pickedPos
                : mq.queue.findIndex(t => queueTrackKey(t) === pickedKey);
        } else {
            idx = pickedPos;
        }
        if (isNaN(idx) || idx < 0 || idx >= mq.queue.length) {
            return interaction.update({
                embeds: [buildMusicNoticeContainer('Bài không còn trong hàng đợi', 'Danh sách có thể đã thay đổi.', 0xF1C40F)], components: buildQueueRemoveRow(mq)
            }).catch(() => null);
        }

        const removed = mq.queue.splice(idx, 1)[0];
        persistSession(guild.id);

        // Cập nhật lại số lượng hàng đợi hiển thị trên tin nhắn "Đang phát" (nếu có)
        if (mq.nowPlayingMessage && mq.current) {
            refreshMusicPanel(mq).catch(() => null);
        }

        if (mq.queue.length === 0) {
            return interaction.update(buildMusicNoticePayload('Đã xoá khỏi hàng đợi', `Đã xoá **${removed.title}**.\nHàng đợi hiện đã **trống**.`, 0x2ECC71)).catch(() => null);
        }

        return interaction.update({
            components: [
                buildMusicNoticeContainer('Đã xoá khỏi hàng đợi', `Đã xoá **${removed.title}**.\n\n${buildQueueListText(mq)}`, 0x2ECC71),
                ...buildQueueRemoveRow(mq)
            ]
        }).catch(() => null);
    }

    // 🎚️ CHỌN HIỆU ỨNG: phát lại chính bài hiện tại từ đúng vị trí đang nghe, áp filter mới.
    if (interaction.isStringSelectMenu() && interaction.customId === 'music_effect_select') {
        const mq = musicQueues.get(guild.id);
        if (!mq || !mq.current) {
            return interaction.update({ embeds: [buildMusicNoticeContainer('Không có bài đang phát', 'Bài đã kết thúc hoặc bot đã rời kênh.', 0x99AAB5)] }).catch(() => null);
        }
        const voiceChannel = member.voice?.channel;
        if (!voiceChannel || voiceChannel.id !== mq.voiceChannelId) {
            return interaction.reply(buildOwnershipRejectPayload('Sai kênh thoại', 'Bạn cần **ở cùng kênh thoại với bot** để đổi hiệu ứng.'));
        }
        // Quyền: giống các nút điều khiển (DJ/owner/admin)
        if (!canControlMusic(guild.id, member, mq)) {
            return interaction.reply(buildOwnershipRejectPayload('Bạn không có quyền', 'Chỉ **DJ**, quản trị viên hoặc người mở panel mới đổi hiệu ứng.'));
        }
        const key = interaction.values[0];
        const isMain = mq.nowPlayingMessage && interaction.message.id === mq.nowPlayingMessage.id;
        if (!AUDIO_EFFECTS[key]) {
            const fallbackPayload = isMain ? buildMusicPayload(mq) : buildEffectsPayload(mq.effect || 'none');
            return interaction.update(fallbackPayload).catch(() => null);
        }
        const expectedTrack = mq.current;
        const expectedGeneration = mq.playGeneration;
        if (isMain) {
            await refreshMusicInteraction(interaction, mq).catch(() => null);
        } else {
            await interaction.deferUpdate().catch(() => null);
        }
        // Chuẩn bị audio mới trong khi bài cũ vẫn phát; chỉ đổi sau gói đầu tiên.
        if (musicQueues.get(guild.id) !== mq || mq.playGeneration !== expectedGeneration) return;
        await changeMusicEffect(guild.id, key, { expectedTrack, expectedGeneration });
        // Cập nhật lại panel "Đang phát" nếu thao tác từ menu popup bên ngoài
        const mqNow = musicQueues.get(guild.id);
        if (!isMain && mqNow === mq && mqNow.current === expectedTrack) {
            await interaction.editReply(buildEffectsPayload(mqNow.effect || 'none')).catch(() => null);
        }
        if (mqNow && mqNow.current && mqNow.nowPlayingMessage && !isMain) {
            refreshMusicPanel(mqNow).catch(() => null);
        }
        return;
    }

    // ==========================================
    // 📂 HANDLER SELECT MENU: PHÂN NHÁNH /HELP
    // ==========================================
    if (interaction.isStringSelectMenu() && interaction.customId === 'sell_item_select') {
        const sellBanCheck = isMinigameBanned(interaction.user.id);
        if (sellBanCheck) return interaction.reply({ content: '🚫 Bạn đang bị cấm minigame, không thể bán đồ!', flags: MessageFlags.Ephemeral });
        const choice = interaction.values[0];
        const userData = getUserData(interaction.user.id);
        const inv = userData.inventory || {};
        
        if (choice === 'sell_ring') {
            if (!inv.nhan_cuoi) return interaction.reply({ content: '❌ Bạn không có nhẫn cưới để bán!', flags: MessageFlags.Ephemeral });
            delete inv.nhan_cuoi;
            userData.balance += 700000;
            saveEconomy();
            return interaction.reply({ content: '✅ Bạn đã bán **Nhẫn Cưới** và thu lại **700,000 Xu**!', flags: MessageFlags.Ephemeral });
        }
        
        if (choice === 'sell_doco') {
            const totalDoCo = (inv.do_co || 0) + (inv.do_co_2 || 0) + (inv.do_co_3 || 0) + (inv.do_co_4 || 0) + (inv.ve_chai || 0);
            if (totalDoCo <= 0) return interaction.reply({ content: '❌ Bạn không có đồ cổ hay vật phẩm nào để bán!', flags: MessageFlags.Ephemeral });
            
            let total = 0;
            let soldMsg = [];
            
            if (inv.do_co_4) {
                let t = 0; for(let i = 0; i < inv.do_co_4; i++) t += Math.floor(Math.random() * 300001) + 200000;
                total += t; soldMsg.push(`🌟 **${inv.do_co_4}x** Đồ Cổ (Truyền Thuyết) → \`+${t.toLocaleString()} xu\``); delete inv.do_co_4;
            }
            if (inv.do_co_3) {
                let t = 0; for(let i = 0; i < inv.do_co_3; i++) t += Math.floor(Math.random() * 50001) + 50000;
                total += t; soldMsg.push(`💜 **${inv.do_co_3}x** Đồ Cổ (Sử Thi) → \`+${t.toLocaleString()} xu\``); delete inv.do_co_3;
            }
            if (inv.do_co_2) {
                let t = 0; for(let i = 0; i < inv.do_co_2; i++) t += Math.floor(Math.random() * 20001) + 15000;
                total += t; soldMsg.push(`💙 **${inv.do_co_2}x** Đồ Cổ (Hiếm) → \`+${t.toLocaleString()} xu\``); delete inv.do_co_2;
            }
            if (inv.do_co) {
                let t = 0; for(let i = 0; i < inv.do_co; i++) t += Math.floor(Math.random() * 5001) + 3000;
                total += t; soldMsg.push(`💚 **${inv.do_co}x** Đồ Cổ (Thường) → \`+${t.toLocaleString()} xu\``); delete inv.do_co;
            }
            if (inv.ve_chai) {
                let t = 0; for(let i = 0; i < inv.ve_chai; i++) t += Math.floor(Math.random() * 2001) + 1000;
                total += t; soldMsg.push(`📦 **${inv.ve_chai}x** Đồ Cũ (Ve chai) → \`+${t.toLocaleString()} xu\``); delete inv.ve_chai;
            }
            
            userData.balance += total;
            recordEconomyIncome(interaction.user.id, interaction.guild?.id, total, 'sell_items');
            saveEconomy();
            return interaction.reply({ 
                content: `💰 **ĐÃ BÁN VẬT PHẨM THÀNH CÔNG!**\n\n${soldMsg.join('\n')}\n\n🎉 **Thu được tổng cộng:** \`+${total.toLocaleString('en-US')} Xu\` (Số dư mới: \`${userData.balance.toLocaleString('en-US')} xu\`)`, 
                flags: MessageFlags.Ephemeral 
            });
        }
    }
    
    if (interaction.isStringSelectMenu() && interaction.customId === 'help_select') {
        const selected = interaction.values[0];

        const HELP_PAGES = {
            help_setup: {
                emoji: '⚙️', title: 'Khởi Tạo Hệ Thống',
                color: '#57F287',
                desc: 'Nhóm lệnh dùng để thiết lập và làm mới toàn bộ hệ thống kênh, bảng nút bấm của bot trên server.',
                fields: [
                    { name: '`/setup`', value: 'Tự động tạo đầy đủ: kênh Welcome, Ticket, Chấm công và toàn bộ bảng nút tương tác.\nBot sẽ phân quyền và gửi bảng điều khiển vào các kênh tương ứng.' },
                    { name: '`/setupdonate`', value: 'Tạo hoặc làm mới riêng kênh **☕-donate** (thông tin chuyển khoản + mã QR).\nĐã tách khỏi `/setup` để bật/làm mới độc lập bất cứ lúc nào.' },
                    { name: '`/category create` · `/category add`', value: 'Dùng `/category create tieu_de:...` tạo bảng danh mục. Thêm mục bằng `/category add ten:... noi_dung:... kenh:#...`; chọn `tin_nhan` để sửa bảng cũ, mặc định dùng bảng mới nhất.' },
                    { name: '`/resetsetup`', value: 'Dọn sạch các bảng nút bấm cũ và gửi lại bộ bảng mới tại phòng tương tác chính.\n⚠️ Dữ liệu giải trí (XP, xu) được bảo toàn, chỉ làm mới giao diện.' },
                ]
            },
            help_welcome: {
                emoji: '👋', title: 'Lời Chào Thành Viên Mới',
                color: '#FEE75C',
                desc: 'Tùy biến lời chào, tạm biệt và cảm ơn Boost theo kênh riêng của máy chủ.',
                fields: [
                    { name: '`/configwelcome [kênh]`', value: 'Ghim cố định kênh hiển thị tin nhắn chào mừng. Bot sẽ ưu tiên kênh này thay vì kênh mặc định.' },
                    { name: '`/setwelcome [tin_nhắn] [nội_dung] [ảnh_nhỏ] [ảnh_lớn]`', value: 'Tùy biến sâu nội dung Embed: văn bản ngoài, mô tả embed, ảnh thumbnail góc phải và ảnh banner phía dưới.\n• `{user}` → tag thành viên mới\n• `{server}` → tên server' },
                    { name: '`/resetwelcome`', value: 'Đặt lại toàn bộ cấu hình lời chào về mặc định ban đầu.' },
                    { name: '`/goodbye bat:true kenh:...`', value: 'Bật tạm biệt khi thành viên rời; dùng `bat:false` để tắt. Tùy chỉnh `tin_nhan`, `noi_dung`, `anh_nho`, `anh_lon` như Welcome.' },
                    { name: '`/boostsetup bat:true kenh:...`', value: 'Bật cảm ơn Boost ở kênh đã chọn; dùng `bat:false` để tắt. Hỗ trợ biến `{user}`, `{server}`, `{count}`, `{boosts}`.' },
                    { name: '`/invites nguoi_moi` hoặc `thanh_vien`', value: 'Xem người đã tham gia qua lời mời hoặc nguồn tham gia của một thành viên. Ghi nhận từ lúc cập nhật, không suy đoán lịch sử cũ.' },
                ]
            },
            help_ticket: {
                emoji: '🎫', title: 'Hệ Thống Ticket Hỗ Trợ',
                color: '#EB459E',
                desc: 'Hệ thống phòng chat ẩn 1-1 giữa thành viên và đội hỗ trợ. Ticket được tạo tự động khi `/setup` chạy.',
                fields: [
                    { name: 'Quy trình hoạt động', value: '① Thành viên bấm nút tạo Ticket → Bot mở phòng chat riêng\n② Staff bấm "Nhận ca" → Được gán vào phòng đó\n③ Staff bấm "Đóng Ticket" → Bot lưu log toàn bộ chat\n④ Log được gửi vào kênh lưu trữ + DM cho người tạo Ticket' },
                    { name: '`/configticket [nội_dung]`', value: 'Tùy chỉnh lời nhắc hướng dẫn hiển thị bên trong phòng Ticket khi vừa được tạo.' },
                    { name: '`/ticketroles cauhinh`', value: 'Chọn 3 vai trò BQT có quyền Quản lý kênh. Bot tag các vai trò này khi tạo ticket và khi Hủy nhận; chọn lại để thay vai trò. `/ticketroles xem` kiểm tra cấu hình.' },
                    { name: '`/addnutticket`', value: 'Tạo panel Ticket mới với tối đa 5 nút/lần, hoặc điền `tin_nhan_id` để thêm tiếp nút vào panel của Mimi (tối đa 25 nút/tin nhắn).' },
                    { name: '`/setupticket`', value: 'Bật/Tắt và tự động gửi hệ thống Ticket hỗ trợ mặc định.' },
                    { name: '⏱️ Tự động', value: 'Ticket không được nhận ca sau **24 giờ** sẽ tự đóng và gửi thông báo. Hủy nhận ca có cooldown **12 giờ**.' },
                ]
            },
            help_verify: {
                emoji: '🛡️', title: 'Xác Thực Thành Viên (Verify)',
                color: '#5865F2',
                desc: 'Hệ thống xác thực hoạt động **độc lập hoàn toàn** khỏi `/setup`. Bạn chủ động bật/tắt khi cần.',
                fields: [
                    { name: '`/setupverify` → chọn **Bật**', value: 'Bot tạo (hoặc dùng lại) kênh xác thực + 2 role (Chưa/Đã xác thực).\nThành viên mới tự động được gán role **Chưa Xác Thực** và bị hạn chế xem kênh cho đến khi bấm xác thực.' },
                    { name: 'ℹ️ Thời hạn xác thực', value: 'Xác thực không tự hết hạn hoặc reset lúc nửa đêm. Quản trị viên chủ động đặt lại khi cần bằng `/resetverify-all` (cần quyền Administrator).' },
                    { name: '`/setupverify` → chọn **Tắt**', value: 'Tắt tính năng xác thực và **mở lại toàn bộ kênh** cho mọi người.\nRole và kênh được ghi nhớ để bật lại nhanh, không mất cấu hình.' },
                    { name: '`/resetverify`', value: 'Chỉ ngắt kết nối và xóa tin nhắn bảng xác thực.\nRole + kênh vẫn tồn tại và được ghi nhớ. Dùng khi muốn gửi lại bảng xác thực mới.' },
                    { name: '⚠️ Lưu ý', value: 'Role của Bot phải có vị trí (position) **cao hơn** role Chưa/Đã Xác Thực trong danh sách Roles của server.' },
                ]
            },
            help_reaction: {
                emoji: '🎭', title: 'Reaction Role — Vai Trò Bằng Emoji',
                color: '#ED4245',
                desc: 'Tạo bảng để thành viên tự chọn vai trò bằng cách thả Emoji. Hệ thống này độc lập hoàn toàn với `/setup`.',
                fields: [
                    { name: '`/reactionrole-create [kênh] [tiêu_đề] [nội_dung]`', value: 'Tạo bảng chọn vai trò mới tại kênh chỉ định. Chọn `mẫu: Tất cả` để tạo sẵn role Nam/Nữ, Game, Vùng miền và bảng menu. Chạy lại dùng cùng bảng. Bot trả về **ID tin nhắn** để thêm mục bằng `/reactionrole-add`.' },
                    { name: '`/reactionrole-add [id_tin_nhắn] [emoji] [vai_trò] [mô_tả]`', value: 'Gắn 1 Emoji vào 1 Vai trò trên bảng. Bot tự thả Emoji lên tin nhắn và cập nhật danh sách hiển thị.\n• Hỗ trợ Autocomplete tự động gợi ý danh sách Emoji server.\n• Nhận diện linh hoạt: gõ `:tên:`, tên không dấu hai chấm, Emoji Unicode (😀) hoặc tag `<:tên:id>`.' },
                    { name: '`/reactionrole-remove [id_tin_nhắn] [emoji]`', value: 'Gỡ 1 Emoji khỏi bảng. Hỗ trợ Autocomplete tự động liệt kê các Emoji đang gắn trên bảng để gỡ cực nhanh.' },
                    { name: '`/reactionrole-reset`', value: 'Xóa **toàn bộ** bảng và dữ liệu Reaction Role trên server. Không ảnh hưởng các tính năng khác.' },
                ]
            },
            help_attendance: {
                emoji: '🕒', title: 'Chấm Công Nhân Sự',
                color: '#57F287',
                desc: 'Hệ thống chấm công tự động được khởi tạo cùng với `/setup`. Không cần cấu hình thêm sau khi setup.',
                fields: [
                    { name: 'Check-In / Check-Out', value: 'Thành viên bấm nút trong kênh chấm công để bắt đầu và kết thúc ca làm.\nBot ghi nhận thời gian và tính số giờ tự động.' },
                    { name: '📊 Báo cáo tuần', value: 'Tự động tổng hợp và gửi báo cáo giờ công của toàn bộ thành viên vào kênh báo cáo.\n🔄 Reset dữ liệu tuần vào **00:00 Thứ Hai** hàng tuần.' },
                    { name: '📋 Lịch sử', value: 'Toàn bộ lịch sử check-in/out được lưu vào config theo từng người và từng server.' },
                ]
            },
            help_admin: {
                emoji: '📢', title: 'Lệnh Admin Thông Báo (Prefix)',
                color: '#FEE75C',
                desc: '⚠️ Yêu cầu quyền **Quản Lý Server** hoặc **Quản Lý Tin Nhắn**.\nLệnh prefix — **không** bắt đầu bằng dấu `/`, gõ thẳng vào kênh chat.',
                fields: [
                    { name: '`misay [nội dung]` hoặc `mis [nội dung]`', value: 'Bot gửi lại đúng nội dung đó trong kênh hiện tại, đồng thời **tự xóa tin nhắn gốc** của Admin.\nDùng để thông báo "thay mặt" server mà không lộ danh tính.' },
                    { name: '💡 Ví dụ', value: '`mis 🔔 Server sẽ bảo trì vào 22:00 tối nay, mọi người lưu ý nhé!`\n→ Bot xóa tin nhắn đó và gửi lại thông báo sạch sẽ.' },
                    { name: '📣 `/thongbao` (Thông báo CHIA MỤC — đẹp, nhiều phần)', value: 'Gửi thông báo dạng khối cao cấp, tự chia nhiều mục có tiêu đề riêng.\n• `kênh` — nơi đăng thông báo\n• `tiêu_đề` — tiêu đề lớn ở đầu\n• `nội_dung` — các mục cách nhau bằng ` | `, mỗi mục dạng `Tiêu đề mục :: nội dung`\n• `màu` (tùy chọn) — viền HEX, VD `#5865F2`\n• `ảnh` / `link_ảnh` — ảnh đính kèm tối đa10MB hoặc linkHTTPS\n• `chân_trang` (tùy chọn) — ghi chú nhỏ ở cuối\n• `gắn_mọi_người` (tùy chọn) — kèm @everyone (cần quyền Nhắc mọi người)\nYêu cầu quyền **Quản Lý Server**.' },
                    { name: '💡 Ví dụ `/thongbao`', value: '`nội_dung:` `Sự kiện :: Đua top cuối tuần! | Phần thưởng :: 10.000 xu cho top 1 | Lưu ý :: Kết thúc 23:59 Chủ Nhật`\n→ Ra thông báo 3 mục gọn gàng, có vạch ngăn.' },
                ]
            },
            help_giveaway: {
                emoji: '🎉', title: 'Hệ Thống Giveaway',
                color: '#F1C40F',
                desc: 'Tổ chức tặng quà ngẫu nhiên cho thành viên. Tách biệt hoàn toàn khỏi `/setup`.\nKênh giveaway chỉ đọc — thành viên không tự nhắn được.',
                fields: [
                    { name: '`/setupgiveaway [Bật/Tắt]`', value: 'Tạo kênh `🎉-giveaway`, khóa chat mọi người, gửi embed giới thiệu.\nYêu cầu quyền **Manage Channels**.' },
                    { name: '`/giveawaycreate [tiêu_đề] [phần_thưởng] [thời_gian] [đơn_vị] [số_người_thắng]`', value: 'Tạo giveaway mới gửi vào kênh giveaway, có 2 nút:\n• **🎉 Tham Gia** — bấm để vào/rút khỏi, số người cập nhật realtime\n• **🌐 Máy Chủ Hỗ Trợ** — link cố định\n\nEmbed hiển thị tiêu đề, phần thưởng, số người thắng, giờ kết thúc và **đếm ngược realtime** (cập nhật mỗi 30 giây).\nKhi hết giờ, bot tự chọn người thắng ngẫu nhiên và thông báo.\nYêu cầu quyền **Manage Server**.' },
                    { name: '🔗 `/invite`', value: 'Tạo link mời **vĩnh viễn** (không hết hạn, không giới hạn lượt dùng) cho server.\nYêu cầu quyền **Create Instant Invite**.' },
                ]
            },
            help_utility: {
                emoji: '🛠️', title: 'Tiện Ích Cá Nhân',
                color: '#E67E22',
                desc: 'Các lệnh tiện ích dành cho mọi thành viên trên server.',
                fields: [
                    { name: '`/afk [lý_do]`', value: 'Bật chế độ treo máy. Bot sẽ tự động trả lời thay bạn nếu có ai đó tag bạn vào tin nhắn.\n**Cách tắt:** Nhắn một tin bất kỳ lên server.' }
                ]
            },
            help_feedback: {
                emoji: '📬', title: 'Hệ Thống Góp Ý',
                color: '#3498DB',
                desc: 'Tách biệt hoàn toàn khỏi `/setup`. Admin tự bật bằng `/setupfeedback`.\nKênh góp ý chỉ đọc — thành viên **không thể tự nhắn**, chỉ bot mới gửi được.',
                fields: [
                    { name: '`/setupfeedback [Bật/Tắt]`', value: '**Bật:** Tạo (hoặc kết nối lại) kênh 📬-góp-ý, khóa quyền nhắn của mọi người, gửi embed hướng dẫn.\n**Tắt:** Tắt tính năng, giữ nguyên kênh để bật lại nhanh.\nYêu cầu quyền **Manage Channels**.' },
                    { name: '`/gopy [loại] [nội_dung]`', value: '**Góp ý công khai** — Embed hiển thị tên và avatar của bạn.\n**Góp ý ẩn danh** — Embed chỉ ghi "Ẩn danh", không lộ danh tính.\nGóp ý được gửi thẳng vào kênh góp ý của server.' },
                ]
            },
            help_embed: {
                emoji: '📝', title: 'Tạo Embed Tùy Chỉnh',
                color: '#5865F2',
                desc: 'Dùng `/sendembed` để tạo và gửi tin nhắn Embed chuyên nghiệp với nút bấm link tùy chỉnh từ bot.\nYêu cầu quyền **Manage Messages**.',
                fields: [
                    { name: '📋 Các trường cơ bản (bắt buộc)', value: '• `kênh` — Kênh gửi embed\n• `tiêu_đề` — Tiêu đề nằm trên cùng\n• `nội_dung` — Nội dung chính (dùng `\\n` để xuống dòng)' },
                    { name: '🎨 Tùy chỉnh giao diện (tùy chọn)', value: '• `màu` — Màu cạnh trái dạng HEX (VD: `#FF5733`)\n• `ảnh_nhỏ` — URL ảnh thumbnail góc phải\n• `ảnh_lớn` — URL ảnh banner phía dưới nội dung\n• `footer` — Dòng chữ nhỏ bên dưới' },
                    { name: '🔘 Nút bấm link (tùy chọn, tối đa 3 nút)', value: '• `nút1_tên` + `nút1_link` — Nút link thứ nhất\n• `nút2_tên` + `nút2_link` — Nút link thứ hai\n• `nút3_tên` + `nút3_link` — Nút link thứ ba\n⚠️ Nút **🌐 Máy Chủ Hỗ Trợ** luôn được thêm tự động, không thể tắt.' },
                    { name: '💡 Ví dụ', value: '`/sendembed kênh:#thông-báo tiêu_đề:🎉 Sự Kiện Mới nội_dung:Hãy tham gia sự kiện... màu:#FF5733 nút1_tên:Đăng Ký nút1_link:https://...`' },
                ]
            },
            help_mod: {
                emoji: '🛡️', title: 'Kiểm Duyệt & Quản Lý Server',
                color: '#E74C3C',
                desc: 'Các lệnh quản lý thành viên, tin nhắn và emoji. Mỗi lệnh yêu cầu quyền tương ứng.',
                fields: [
                    { name: '🖼️ `/avatar [@người]`', value: 'Xem ảnh đại diện (kích thước gốc) của bản thân hoặc bất kỳ thành viên nào trong server. Có link tải ảnh.' },
                    { name: '✨ `/setupemoji` · `/addemoji [nguồn/ảnh] [tên]` · `miaddemoji`', value: 'Cài bộ emoji Mimi hoặc thêm emoji tùy chỉnh vào server.\n• Hỗ trợ: trang emoji.gg/discadia có ảnh công khai, link ảnh trực tiếp, emoji Discord `<:tên:id>` và tệp đính kèm.\nYêu cầu quyền **Quản lý biểu cảm máy chủ**.' },
                    { name: '🗑️ `/clear [số_lượng]`', value: 'Xóa hàng loạt tin nhắn gần nhất trong kênh hiện tại (1-100 tin).\n⚠️ Chỉ xóa được tin nhắn trong **14 ngày** gần đây.\nYêu cầu quyền **Manage Messages**.' },
                    { name: '👢 `/kick [@thành_viên] [lý_do]`', value: 'Kick thành viên khỏi server. Họ có thể tham gia lại nếu có link invite.\nYêu cầu quyền **Kick Members**.' },
                    { name: '🔨 `/ban [@thành_viên] [lý_do] [xóa_tin_nhắn]`', value: 'Ban vĩnh viễn thành viên khỏi server. Tùy chọn xóa tin nhắn 0-7 ngày gần đây.\nYêu cầu quyền **Ban Members**.' },
                    { name: '⚠️ `/canhcao [@thành_viên] [lý_do]`', value: 'Cảnh cáo thủ công. Dùng chung 1 bộ đếm với cảnh cáo tự động (vi phạm từ cấm).\nCứ **5 lần Cảnh Cáo** → tự động **Mute**.\nYêu cầu quyền **Moderate Members**.' },
                    { name: '🔇 `/mute [@thành_viên] [lý_do]`', value: 'Timeout thành viên — thời gian **tự động leo thang theo số lần**: 1 phút → 1 giờ → 1 ngày → 3 ngày → 7 ngày (từ lần 5 trở đi giữ 7 ngày).\nDùng chung 1 bộ đếm với mute tự động (đủ 5 lần Cảnh Cáo).\nVí dụ: `/mute @user spam`\nYêu cầu quyền **Moderate Members**.' },
                    { name: '🚫 Hệ thống Từ Cấm', value: 'Gõ vào kênh **📵-quản-lý-từ-cấm** (tạo tự động qua `/setup`) để thêm/xóa từ cấm (`-từ` để xóa, `list` để xem).\nBot quét TẤT CẢ kênh, tự xóa tin nhắn vi phạm + **Cảnh Cáo** người gửi.\nCứ **5 Cảnh Cáo → 1 Mute → (5 Mute → 1 Kick → 5 Kick → 1 Ban)**.' },
                    { name: '🛠️ `/kyluat [@thành_viên] [loại] [giá_trị]`', value: 'Xem hoặc chỉnh tay số đếm Cảnh cáo/Mute/Kick/Ban của 1 người — dùng để "chia lại" cho khớp mốc thời gian mong muốn.\nYêu cầu quyền **Manage Guild**.' },
                    { name: '🔁 Gỡ xác thực khi mute', value: 'Bật bằng `/setupverify gỡ_xác_thực_khi_mute:True`. Khi mute ai đó (trừ bot), bot sẽ tự gỡ role Đã Xác Thực và trả về Chưa Xác Thực.' },
                    { name: '📋 `/setupmodlog [Bật/Tắt]`', value: 'Tạo kênh **📋-nhật-ký-quản-trị** riêng — chỉ Admin thấy được. Tự động ghi lại: kick/ban/mute, tin nhắn bị sửa/xóa, đổi biệt danh/tên tài khoản/avatar.\nYêu cầu quyền **Manage Guild**.' },
                    { name: '🔍 Tra cứu lịch sử kỷ luật', value: 'Tại kênh **📋-nhật-ký-quản-trị**, Admin gửi thẳng **ID** (hoặc @tag) một thành viên → bot trả lại số lần người đó từng bị **Mute / Kick / Ban**.' },
                    { name: '⚖️ Tự động leo thang kỷ luật', value: 'Hệ thống tự đếm dồn theo từng thành viên:\n• Cứ **5 lần Mute** → bot tự động **Kick** người đó.\n• Cứ **5 lần Kick** (kể cả kick thủ công lẫn tự động) → bot tự động **Ban vĩnh viễn**.' },
                ]
            },
            help_economy: {
                emoji: '💰', title: 'Hệ Thống Kinh Tế & Nông Trại',
                color: '#2ECC71',
                desc: '🌐 Dữ liệu XP, xu và nông trại **đồng bộ toàn cầu** giữa tất cả server có bot.',
                fields: [
                    { name: '🌾 `mifarm` / `minongtrai` / `/farm`', value: 'Mở nông trại MIMI Farm thời gian thực: Gieo hạt, tưới nước, thu hoạch và làm giàu.' },
                    { name: '💧 `mituoicay` / `mituoi`', value: 'Tưới nước nhanh cho các ô cây trồng. Cây cần tưới đủ **3 lần** đúng hạn mới chín. Quá hạn không tưới cây sẽ **khô héo**!' },
                    { name: '🌾 `mithuhoach` / `mith`', value: 'Thu hoạch tất cả cây đã chín rộ lấy Xu và nông sản.' },
                    { name: '🧺 `mibannongsan` / `mibns`', value: 'Bán toàn bộ nông sản tích trữ trong kho lấy Xu thưởng.' },
                    { name: '🛒 `mishop` / `mis` / `/shop`', value: 'Chọn hạt giống rồi nhập số lượng 1–9999 trong biểu mẫu để mua nhiều hạt một lần. Có thể Mua thêm ô đất (tối đa 9 ô), Nhẫn Cưới, Ảnh Bìa Profile.' },
                    { name: '🎁 `midaily` / `mid` · `minhiemvu` / `/nhiemvu`', value: 'Điểm danh hàng ngày nhận **1,000 xu** và Mimi giao một nhiệm vụ ngẫu nhiên mỗi ngày. Dùng `minhiemvu nhan` để nhận thưởng nhiệm vụ.' },
                    { name: '👤 `miprofile` / `mip`', value: 'Xem hồ sơ cá nhân: Cấp độ, thanh XP, số dư ví, tình trạng kết hôn.' },
                    { name: '💳 `micash` / `mic`', value: 'Xem nhanh số dư ví hiện có.' },
                    { name: '💸 `migive @người [số]` / `mig`', value: 'Chuyển xu cho người khác trong server.' },
                    { name: '💍 `mikethon @người` & `milyhon`', value: 'Cầu hôn người bạn yêu (cần có Nhẫn Cưới trong túi đồ) hoặc ly hôn.' },
                    { name: '🔍 `mitimdo` & `mikho`', value: 'Nhặt đồ ve chai giải trí và bán lấy xu.' },
                    { name: '🤖 Tự động cộng XP khi chat', value: 'Chat bình thường tự cộng XP + 5 xu. Đủ ngưỡng bot thông báo **Level Up** và thưởng **5,000 xu**.' }
                ]
            },
            help_game: {
                emoji: '🎰', title: 'Trò Chơi Giải Trí & Casino',
                color: '#ED4245',
                desc: '⚠️ **Tất cả lệnh cược giới hạn tối đa 250,000 xu/lần. Dùng `all` thay cho 250,000.**\nLệnh prefix — **không** bắt đầu bằng `/`.',
                fields: [
                    { name: '🪙 `micf` / `micoinflip [số/all] [ngua/sap]`', value: 'Lật đồng xu — đoán đúng nhân đôi cược.\nVd: `micf all ngua`' },
                    { name: '🎲 `mitx` / `mitaixiu [số/all] [tai/xiu]`', value: 'Tung 1 xúc xắc — Tài (4-6) / Xỉu (1-3). Đoán đúng nhân đôi.\nVd: `mitx all tai`' },
                    { name: '⚀ `mid6` / `mixucxac [số/all] [cao/thap/le/chan]`', value: 'Tung 2 xúc xắc — đặt Cao (tổng ≥7) / Thấp (<7) / Lẻ / Chẵn.\nVd: `mid6 all cao`' },
                    { name: '🎲 `mibc` / `mibaucua [số/all] [con_vật]`', value: 'Bầu Cua Tôm Cá — chọn 1 trong 6 con vật (bau/cua/tom/ca/ga/nai), trúng ăn x1/x2/x3.' },
                    { name: '✂️ `mikbg` / `mikeobuagiay [số/all] [keo/bua/giay]`', value: 'Kéo Búa Giấy — đấu trực tiếp với Bot. Thắng x2, hòa hoàn, thua mất cược.' },
                    { name: '🎰 `misl` / `mislot [số/all]`', value: 'Máy Kéo Slot — quay 3 ô ngẫu nhiên ăn theo hệ số x2 → x10.' },
                    { name: '🥣 `mixd` / `mixocdia [số/all] [chan/le]`', value: 'Xóc Đĩa — lắc 4 đĩa, đặt Chẵn hoặc Lẻ số mặt Đỏ.' },
                    { name: '🃏 `mibj` / `miblackjack [số/all]`', value: 'Blackjack (Xì dách 21 điểm) đấu trí với Bot bằng nút bấm.' },
                    { name: '🎯 `mig3` / `midoanso [số/all] [1-10]`', value: 'Đoán đúng số bí ẩn từ 1-10 → thắng **x5** tiền cược!' },
                    { name: '💎 `midao` / `/daokimcuong [số/all]`', value: 'Đào Kim Cương — Ma trận 3x3 chứa 7 Kim Cương & 2 Quả Bom. Ăn càng nhiều ô thưởng càng nhân dồn (tới x28.5), bấm Rút Tiền an toàn bất cứ lúc nào! Nếu không cược tiền: đào khoáng sản (Kim Cương, Hồng Ngọc, Quặng Vàng...) tích lũy vào kho đồ `mikho`.' },
                    { name: '📈 `micaothap` / `mict` / `/caothap [số/all]`', value: 'Game Cao Thấp (Hi-Lo) — Rút bài 52 lá, dự đoán lá tiếp theo Cao hơn hay Thấp hơn lá hiện tại. Chuỗi thắng nhân dồn tiền thưởng, có thể bấm Rút Tiền bất kỳ lúc nào.' },
                    { name: '🏆 `mitop` / `mit`', value: 'Xem bảng xếp hạng **Top 10 đại gia nhiều xu nhất** toàn hệ thống.' },
                    { name: '🛠️ `/resetbalance` (Chỉ Owner)', value: '`add [số]` — Thêm xu | `max` — Về tối đa | `resetuser [@tag]` — Reset 1 người | `resetall` — Xóa toàn bộ' },
                    { name: '🔧 `/setprefix [tiền_tố]` (Admin)', value: 'Thay tiền tố lệnh prefix cả server (mặc định: `mi`). VD: `/setprefix m` → `mdaily`, `mcash`, `mtop`...' }
                ]
            },
            help_music: {
                emoji: '🎵', title: 'Nghe Nhạc',
                color: '#1DB954',
                desc: 'Tìm và phát nhạc trực tiếp từ **YouTube, SoundCloud, Spotify, Bandcamp, Twitch, Vimeo**... trong kênh thoại. Panel **Đang phát** hiển thị thanh tiến trình trực tiếp và toàn bộ điều khiển bằng **nút bấm**.',
                fields: [
                    { name: '🔊 Vào & Rời Kênh — `/join` · `/leave` · `mijoin` · `mileave`', value: '`/join` — Mời bot vào kênh thoại của bạn trước.\n`/leave` — Ngắt kết nối và cho bot rời khỏi kênh thoại.' },
                    { name: '▶️ Phát nhạc — `/play [từ_khóa]` · `miplay` / `mipl`', value: 'Vào **kênh thoại** trước, rồi nhập tên bài hoặc dán link bài/playlist **YouTube, SoundCloud**. Playlist thêm tối đa **50 bài/lượt**, hàng đợi tối đa **200 bài**.\nTên bài mặc định tìm và giữ nguồn **YouTube**. Dùng `sc: tên bài` để chọn SoundCloud; `/play` với `nguồn: Tự động` mới cho phép chuyển nguồn dự phòng.' },
                    { name: '🎛️ Hàng nút điều khiển (4 hàng dưới panel Đang phát)', value: '**Hàng 1:** ▶️/⏸️ Tạm dừng·Tiếp tục • ⏭️ Bỏ qua • ⏹️ Dừng & Thoát • 🔁 Lặp (Tắt→Bài→Hàng đợi)\n**Hàng 2:** 🔉/🔊 Giảm·Tăng âm • 📋 Hàng đợi • 💖 Yêu thích bài đang nghe\n**Hàng 3:** 📻 Autoplay • ♾️ 24/7 • 🎛️ Hiệu ứng • 🎤 Lời bài hát\n**Hàng 4:** ⏪ −10s • ⏩ +10s • 🔄 Phát lại từ đầu • 🔀 Xáo trộn • 🗑️ Xoá hàng đợi' },
                    { name: '🎚️ Hiệu ứng âm thanh — nút 🎛️ · `mifx` / `mihieuung`', value: 'Áp **live** ngay tại vị trí đang nghe (không cắt nhạc): Bassboost, Nightcore, Chill Lofi, Vaporwave, 8D, Soft/Warm, Tremolo, Sped 1.5x, hoặc **Tắt** để về gốc.' },
                    { name: '📻 Autoplay & ♾️ 24/7', value: '**Autoplay** (nút 📻 · `miradio`): hết hàng đợi bot tự phát bài liên quan.\n**24/7** (nút ♾️ · `mistay`): bot ở lại kênh kể cả khi hết bài / không còn ai nghe.' },
                    { name: '⏩ Tua & 🔀 Xáo trộn', value: '`/sek [thời_điểm]` · `misek` — tua tới giây/phút bất kỳ (`90`, `1:30`, `1m30s`).\nNút **🔀 Xáo trộn** trộn ngẫu nhiên hàng đợi; **🔄 Phát lại** phát bài hiện tại từ đầu.' },
                    { name: '💖 Yêu thích & 📁 Album cá nhân', value: '`/yeuthich` · nút 💖 · `mifav` — xem/​phát danh sách bài đã tim.\n`/album` · `mialbum` — tạo album riêng, thêm bài đang nghe, phát lại cả album bất cứ lúc nào.' },
                    { name: '🎤 Lời bài hát & 📋 Hàng đợi', value: 'Nút 🎤 · `milyrics` — lấy lời bài đang phát (miễn phí qua lrclib).\n`/queue` hoặc nút 📋 — xem hàng đợi kèm **menu xoá từng bài** (chỉ mình bạn thấy).' },
                    { name: '⚠️ Lưu ý', value: '• Chỉ thành viên **cùng kênh thoại** với bot (hoặc **DJ**/quản trị viên nếu server đã đặt DJ role) mới điều khiển được.\n• Bot tự rời sau **2 phút** khi hết hàng đợi (trừ khi bật 24/7), hoặc rời ngay khi không còn ai nghe.\n• Cần quyền **Kết nối** và **Nói** trong kênh thoại.' },
                ]
            },
            help_voiceroom: {
                emoji: '🔊', title: 'Phòng Voice Riêng Tự Động',
                color: '#5865F2',
                desc: 'Hệ thống tạo phòng voice riêng tự động (Join-to-Create). Tách biệt hoàn toàn khỏi `/setup`.',
                fields: [
                    { name: '`/setupvoiceroom` → chọn **Bật**', value: 'Bot tạo danh mục **🔊 VOICE ROOM** gồm:\n• Kênh thoại **➕ Tạo Phòng Voice** — vào đây để tự động có phòng riêng.\n• Kênh **🔧-quản-lý-voice** — khóa chat, chỉ chứa bảng nút quản lý + nút **🌐 Máy Chủ Hỗ Trợ** cố định.' },
                    { name: '🚪 Cách hoạt động', value: '① Vào kênh **➕ Tạo Phòng Voice** → Bot tự tạo 1 phòng thoại mang tên bạn và đẩy bạn sang đó ngay.\n② Bạn là **chủ phòng riêng** đó, có toàn quyền quản lý.\n③ Rời khỏi phòng và không còn ai bên trong → Bot **tự động xóa phòng**.' },
                    { name: '⚙️ Bảng quản lý phòng (tại kênh 🔧-quản-lý-voice)', value: 'Bấm nút **"Quản Lý Phòng Của Tôi"** trong khi đang ở phòng riêng để mở bảng chỉ mình bạn thấy, gồm:\n• 🔒/🔓 Khóa / Mở phòng\n• 🙈/👁️ Ẩn / Hiện phòng\n• ✏️ Đổi tên phòng\n• 🔢 Đặt giới hạn thành viên (0-99)\n• 👢 Kick thành viên ra khỏi phòng\n• 👑 Chuyển quyền chủ phòng cho người khác\n• 🗑️ Xóa phòng ngay lập tức' },
                    { name: '`/setupvoiceroom` → chọn **Tắt**', value: 'Tắt tính năng — kênh vẫn được giữ nguyên để bật lại nhanh, không mất cấu hình.' },
                ]
            },
            help_donate: {
                emoji: '☕', title: 'Ủng Hộ Duy Trì MIMI BOT',
                color: '#F5B942',
                desc: 'MIMI BOT được duy trì và phát triển thêm tính năng mới nhờ sự ủng hộ từ cộng đồng.',
                fields: [
                    { name: '☕ Kênh donate riêng', value: 'Admin chạy `/setupdonate` để tạo/làm mới kênh **☕-donate** — mọi người chỉ **xem** được, không nhắn tin được, luôn hiển thị sẵn thông tin chuyển khoản + mã QR.' },
                    { name: '💬 Lệnh `/donate`', value: 'Bất kỳ ai cũng có thể gõ `/donate` để xem nhanh thông tin ủng hộ + mã QR ngay tại kênh đang chat.' },
                    { name: '🏦 Ngân hàng', value: 'Vietcombank' },
                    { name: '💳 Số tài khoản', value: '`9369144188`' },
                    { name: '👤 Chủ tài khoản', value: '`DAO NGOC QUANG`' },
                ]
            },
        };

        const page = HELP_PAGES[selected];
        if (!page) return interaction.update({});

        return interaction.update(buildHelpPage(page, extractActionRows(interaction.message)));
    }

    const ECONOMY_INTERACTION_PREFIXES = ['marry_', 'buy_ring', 'bj_'];
    if (ECONOMY_INTERACTION_PREFIXES.some(p => interaction.customId && interaction.customId.startsWith(p))) {
        const banInfo = isMinigameBanned(interaction.user.id);
        if (banInfo) {
            return interaction.reply({
                content: `🚫 **BẠN ĐÃ BỊ CẤM THAM GIA MINIGAME & TÍNH NĂNG KINH TẾ!**\n📝 **Lý do:** ${banInfo.reason || 'Vi phạm quy định giải trí'}`,
                flags: MessageFlags.Ephemeral
            });
        }
    }

    if (interaction.isStringSelectMenu() && interaction.customId === 'shop_seed_select') {
        const seedId = interaction.values[0].replace('buy_seed_', '');
        const crop = Object.hasOwn(FARM_CROPS, seedId) ? FARM_CROPS[seedId] : null;
        if (!crop) return interaction.reply({ content: 'Loại hạt giống không hợp lệ.', flags: MessageFlags.Ephemeral });
        if (isMinigameBanned(interaction.user.id)) return interaction.reply({ content: 'Bạn đang bị hạn chế tính năng kinh tế.', flags: MessageFlags.Ephemeral });
        const modal = new ModalBuilder().setCustomId(`shop_seed_quantity:${seedId}:${interaction.user.id}`).setTitle(`Mua hạt ${crop.name}`.slice(0, 45));
        const quantity = new TextInputBuilder().setCustomId('quantity').setLabel('Số lượng (1–9999)').setStyle(TextInputStyle.Short)
            .setPlaceholder(`Đơn giá ${crop.seedPrice.toLocaleString('vi-VN')} xu / hạt`).setMinLength(1).setMaxLength(4).setRequired(true);
        modal.addComponents(new ActionRowBuilder().addComponents(quantity));
        return interaction.showModal(modal);
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('shop_seed_quantity:')) {
        const [, seedId, ownerId] = interaction.customId.split(':');
        const crop = Object.hasOwn(FARM_CROPS, seedId) ? FARM_CROPS[seedId] : null;
        if (!crop || ownerId !== interaction.user.id) return interaction.reply({ content: 'Phiếu mua hạt không hợp lệ.', flags: MessageFlags.Ephemeral });
        if (isMinigameBanned(interaction.user.id)) return interaction.reply({ content: 'Bạn đang bị hạn chế tính năng kinh tế.', flags: MessageFlags.Ephemeral });
        const userData = getUserData(interaction.user.id);
        const farm = getFarmData(interaction.user.id);
        const result = purchaseSeeds({ user: userData, farm, crop, seedId, quantity: interaction.fields.getTextInputValue('quantity') });
        if (!result.ok) return interaction.reply({ content: result.error, flags: MessageFlags.Ephemeral });
        addTransaction(interaction.user.id, 'buy', -result.cost, `Mua ${result.count} hạt ${crop.name}`);
        saveEconomy();
        const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('farm_open_btn').setLabel('Vào nông trại').setStyle(ButtonStyle.Success));
        return interaction.reply({ content: `Đã mua **${result.count} hạt ${crop.name}** với giá **${result.cost.toLocaleString('vi-VN')} xu**.\nTrong kho: **${result.stock} hạt** · Số dư: **${userData.balance.toLocaleString('vi-VN')} xu**.`, components: [row], flags: MessageFlags.Ephemeral });
    }

    if (interaction.isStringSelectMenu() && interaction.customId === 'farm_plant_seed_select') {
        const seedId = interaction.values[0];
        const crop = FARM_CROPS[seedId];
        if (!crop) return interaction.reply({ content: '❌ Loại hạt giống không hợp lệ!', flags: MessageFlags.Ephemeral });

        const farm = getFarmData(interaction.user.id);
        if (!farm.inventory.seeds[seedId] || farm.inventory.seeds[seedId] <= 0) {
            return interaction.reply({ content: `❌ Bạn không có **Hạt ${crop.name}** nào trong kho! Hãy vào Cửa Hàng để mua thêm.`, flags: MessageFlags.Ephemeral });
        }

        const emptyPlot = farm.plots.find(p => !p.crop);
        if (!emptyPlot) {
            return interaction.reply({ content: '❌ Tất cả ô đất của bạn đều đã được gieo trồng! Hãy mua thêm ô đất trong Cửa Hàng hoặc chờ thu hoạch.', flags: MessageFlags.Ephemeral });
        }

        farm.inventory.seeds[seedId] -= 1;
        emptyPlot.crop = seedId;
        emptyPlot.waterCount = 0;
        emptyPlot.plantedAt = Date.now();
        emptyPlot.lastWateredAt = null;
        emptyPlot.withered = false;
        saveEconomy();

        const payload = buildFarmPayload(interaction.user, getUserData(interaction.user.id));
        await interaction.update(payload).catch(() => null);
        return interaction.followUp({ content: `🌱 Đã gieo thành công **${crop.name}** vào **Ô ${emptyPlot.id + 1}**! Hãy tưới nước lần 1 ngay để cây lớn nhé.`, flags: MessageFlags.Ephemeral });
    }

    if (interaction.isButton()) {
        // ==========================================
        // 🌾 XỬ LÝ CÁC NÚT NÔNG TRẠI & CỬA HÀNG
        // ==========================================
        if (customId === 'farm_open_btn' || customId === 'farm_refresh') {
            const userData = getUserData(interaction.user.id);
            const payload = buildFarmPayload(interaction.user, userData);
            if (interaction.message && interaction.message.editable) {
                return interaction.update(payload).catch(() => interaction.reply(payload));
            }
            return interaction.reply(payload);
        }

        if (customId === 'farm_water') {
            const userData = getUserData(interaction.user.id);
            const farm = getFarmData(interaction.user.id);
            const now = Date.now();
            let wateredCount = 0;

            farm.plots.forEach(plot => {
                if (!plot.crop) return;
                updatePlotStatus(plot);
                if (plot.withered || plot.waterCount >= 3) return;

                const cropInfo = FARM_CROPS[plot.crop];
                if (!cropInfo) return;

                if (plot.waterCount === 0) {
                    plot.waterCount = 1;
                    plot.lastWateredAt = now;
                    wateredCount++;
                } else {
                    const elapsed = now - plot.lastWateredAt;
                    if (elapsed >= cropInfo.waterCooldownMs) {
                        plot.waterCount += 1;
                        plot.lastWateredAt = now;
                        wateredCount++;
                    }
                }
            });

            saveEconomy();
            const payload = buildFarmPayload(interaction.user, userData);
            await interaction.update(payload).catch(() => null);
            if (wateredCount > 0) {
                return interaction.followUp({ content: `💧 Đã tưới nước thành công cho **${wateredCount} ô cây**!`, flags: MessageFlags.Ephemeral });
            }
            return;
        }

        if (customId === 'farm_plant_menu') {
            const farm = getFarmData(interaction.user.id);
            const availableSeeds = [];
            for (const s in farm.inventory.seeds) {
                if (farm.inventory.seeds[s] > 0 && FARM_CROPS[s]) {
                    const c = FARM_CROPS[s];
                    availableSeeds.push(
                        new StringSelectMenuOptionBuilder()
                            .setLabel(`${c.name} (Có: ${farm.inventory.seeds[s]} hạt)`)
                            .setValue(s)
                            .setEmoji(c.emoji)
                            .setDescription(`Tưới ${c.waterCooldownMs / 60000}p/lần | Thu hoạch: ${c.harvestPrice.toLocaleString()} xu`)
                    );
                }
            }

            if (availableSeeds.length === 0) {
                return interaction.reply({ content: '❌ Bạn chưa có hạt giống nào trong kho! Hãy vào **Cửa Hàng Hạt & Đất** để mua.', flags: MessageFlags.Ephemeral });
            }

            const plantMenu = new StringSelectMenuBuilder()
                .setCustomId('farm_plant_seed_select')
                .setPlaceholder('🌱 Chọn loại hạt giống để gieo vào ô trống...')
                .addOptions(availableSeeds);

            const row = new ActionRowBuilder().addComponents(plantMenu);
            return interaction.reply({ content: '🌱 **CHỌN HẠT GIỐNG ĐỂ GIEO:**', components: [row], flags: MessageFlags.Ephemeral });
        }

        if (customId === 'farm_harvest') {
            const userData = getUserData(interaction.user.id);
            const farm = getFarmData(interaction.user.id);
            let harvestedCrops = [];
            let totalCoins = 0;

            farm.plots.forEach(plot => {
                if (!plot.crop) return;
                updatePlotStatus(plot);
                if (!plot.withered && plot.waterCount >= 3) {
                    const cropInfo = FARM_CROPS[plot.crop];
                    if (cropInfo) {
                        harvestedCrops.push(`${cropInfo.emoji} **${cropInfo.name}** (+${cropInfo.harvestPrice.toLocaleString()} xu)`);
                        totalCoins += cropInfo.harvestPrice;
                        farm.inventory.harvest[plot.crop] = (farm.inventory.harvest[plot.crop] || 0) + 1;
                    }
                    plot.crop = null;
                    plot.waterCount = 0;
                    plot.plantedAt = null;
                    plot.lastWateredAt = null;
                    plot.withered = false;
                }
            });

            if (harvestedCrops.length > 0) {
                userData.balance += totalCoins;
                recordEconomyIncome(interaction.user.id, interaction.guild?.id, totalCoins, 'farm_harvest');
                advanceDailyQuest(interaction.user.id, 'harvest', 1);
                saveEconomy();
                const payload = buildFarmPayload(interaction.user, userData);
                await interaction.update(payload).catch(() => null);
                return interaction.followUp({
                    content: `🎉 **BỘI THU RỒI!** Bạn đã thu hoạch:\n${harvestedCrops.join('\n')}\n💰 Nhận ngay: \`+${totalCoins.toLocaleString()} xu\` (Số dư mới: \`${userData.balance.toLocaleString()} xu\`)`,
                    flags: MessageFlags.Ephemeral
                });
            }
            return interaction.reply({ content: '🌾 Chưa có cây nào chín rộ để thu hoạch!', flags: MessageFlags.Ephemeral });
        }

        if (customId === 'farm_clear_withered') {
            const userData = getUserData(interaction.user.id);
            const farm = getFarmData(interaction.user.id);
            let clearedCount = 0;

            farm.plots.forEach(plot => {
                updatePlotStatus(plot);
                if (plot.withered) {
                    plot.crop = null;
                    plot.waterCount = 0;
                    plot.plantedAt = null;
                    plot.lastWateredAt = null;
                    plot.withered = false;
                    clearedCount++;
                }
            });

            if (clearedCount > 0) {
                saveEconomy();
                const payload = buildFarmPayload(interaction.user, userData);
                await interaction.update(payload).catch(() => null);
                return interaction.followUp({ content: `🧹 Đã dọn sạch cỏ và rác cho **${clearedCount} ô đất**! Giờ bạn có thể gieo hạt mới.`, flags: MessageFlags.Ephemeral });
            }
            return interaction.reply({ content: '🌱 Không có ô đất nào bị héo cần dọn!', flags: MessageFlags.Ephemeral });
        }

        if (customId === 'farm_shop') {
            const userData = getUserData(interaction.user.id);
            const farm = getFarmData(interaction.user.id);
            const nextPlot = farm.plots.length + 1;
            const nextPlotPrice = PLOT_UPGRADE_PRICES[nextPlot] || 0;

            const shopEmbed = new EmbedBuilder()
                .setColor('#F1C40F')
                .setTitle('🛒 SIÊU THỊ NÔNG DÂN MIMI')
                .setDescription(
                    `💰 **Số dư của bạn:** \`${userData.balance.toLocaleString('en-US')} xu\`\n\n` +
                    `🌱 **DANH MỤC HẠT GIỐNG:**\n` +
                    `• 🌾 **Hạt Lúa Mì** — \`500 xu\` *(Tưới 3p/lần | Thu hoạch: 2,000 xu)*\n` +
                    `• 🍅 **Hạt Cà Chua** — \`2,000 xu\` *(Tưới 10p/lần | Thu hoạch: 8,000 xu)*\n` +
                    `• 🌽 **Hạt Bắp Ngô** — \`5,000 xu\` *(Tưới 20p/lần | Thu hoạch: 20,000 xu)*\n` +
                    `• 🍓 **Hạt Dâu Tây** — \`15,000 xu\` *(Tưới 45p/lần | Thu hoạch: 65,000 xu)*\n` +
                    `• 🍉 **Hạt Dưa Hấu** — \`40,000 xu\` *(Tưới 90p/lần | Thu hoạch: 180,000 xu)*\n` +
                    `• 🌟 **Cây Tiền Vàng** — \`100,000 xu\` *(Tưới 180p/lần | Thu hoạch: 450,000 xu)*\n\n` +
                    `🏡 **MỞ RỘNG Ô ĐẤT:**\n` +
                    `• Hiện tại: \`${farm.plots.length}/${MAX_FARM_PLOTS} ô\`\n` +
                    `• Mua thêm Ô thứ **${nextPlot <= MAX_FARM_PLOTS ? nextPlot : 'MAX'}**: ` +
                    (nextPlot <= MAX_FARM_PLOTS ? `\`${nextPlotPrice.toLocaleString()} xu\`` : `*(Đã đạt tối đa)*`)
                )
                .setFooter({ text: 'Chọn hạt giống trong menu bên dưới để mua' });

            const selectMenu = new StringSelectMenuBuilder()
                .setCustomId('shop_seed_select')
                .setPlaceholder('🌱 Chọn loại Hạt Giống muốn mua...')
                .addOptions(
                    new StringSelectMenuOptionBuilder().setLabel('Hạt Lúa Mì (500 xu)').setValue('buy_seed_lua_mi').setEmoji('🌾').setDescription('Thu hoạch: 2,000 xu | Lớn nhanh 3p/lần'),
                    new StringSelectMenuOptionBuilder().setLabel('Hạt Cà Chua (2,000 xu)').setValue('buy_seed_ca_chua').setEmoji('🍅').setDescription('Thu hoạch: 8,000 xu | Tưới 10p/lần'),
                    new StringSelectMenuOptionBuilder().setLabel('Hạt Bắp Ngô (5,000 xu)').setValue('buy_seed_bap').setEmoji('🌽').setDescription('Thu hoạch: 20,000 xu | Tưới 20p/lần'),
                    new StringSelectMenuOptionBuilder().setLabel('Hạt Dâu Tây (15,000 xu)').setValue('buy_seed_dau_tay').setEmoji('🍓').setDescription('Thu hoạch: 65,000 xu | Tưới 45p/lần'),
                    new StringSelectMenuOptionBuilder().setLabel('Hạt Dưa Hấu (40,000 xu)').setValue('buy_seed_dua_hau').setEmoji('🍉').setDescription('Thu hoạch: 180,000 xu | Tưới 90p/lần'),
                    new StringSelectMenuOptionBuilder().setLabel('Cây Tiền Vàng (100,000 xu)').setValue('buy_seed_cay_vang').setEmoji('🌟').setDescription('Thu hoạch: 450,000 xu | Cực thịnh 3h/lần')
                );

            const rowMenu = new ActionRowBuilder().addComponents(selectMenu);
            const rowButtons = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('shop_buy_plot').setLabel(`🚜 Mua Thêm Đất (${nextPlot <= MAX_FARM_PLOTS ? nextPlotPrice.toLocaleString() + ' xu' : 'Đã Đạt Max'})`).setStyle(ButtonStyle.Success).setDisabled(nextPlot > MAX_FARM_PLOTS),
                new ButtonBuilder().setCustomId('farm_open_btn').setLabel('🌾 Quay Lại Vườn').setStyle(ButtonStyle.Primary)
            );

            return interaction.reply({ embeds: [shopEmbed], components: [rowMenu, rowButtons], flags: MessageFlags.Ephemeral });
        }

        if (customId === 'farm_sell_all') {
            const sellBanCheck = isMinigameBanned(interaction.user.id);
            if (sellBanCheck) return interaction.reply({ content: '🚫 Bạn đang bị cấm minigame, không thể bán đồ!', flags: MessageFlags.Ephemeral });
            const userData = getUserData(interaction.user.id);
            const farm = getFarmData(interaction.user.id);
            let totalSold = 0;
            let totalCoins = 0;
            let details = [];

            for (const cropId in farm.inventory.harvest) {
                const count = farm.inventory.harvest[cropId] || 0;
                if (count > 0 && FARM_CROPS[cropId]) {
                    const price = count * FARM_CROPS[cropId].harvestPrice;
                    totalCoins += price;
                    totalSold += count;
                    details.push(`${FARM_CROPS[cropId].emoji} **${count}x ${FARM_CROPS[cropId].name}** → \`${price.toLocaleString()} xu\``);
                    farm.inventory.harvest[cropId] = 0;
                }
            }

            if (totalSold > 0) {
                userData.balance += totalCoins;
                addTransaction(interaction.user.id, 'in', totalCoins, 'Bán nông sản');
                recordEconomyIncome(interaction.user.id, interaction.guild?.id, totalCoins, 'farm_sell');
                saveEconomy();
                const payload = buildFarmPayload(interaction.user, userData);
                await interaction.update(payload).catch(() => null);
                return interaction.followUp({
                    content: `🧺 **ĐÃ BÁN HẾT NÔNG SẢN!**\n${details.join('\n')}\n💰 Nhận về: \`+${totalCoins.toLocaleString()} xu\` (Số dư mới: \`${userData.balance.toLocaleString()} xu\`)`,
                    flags: MessageFlags.Ephemeral
                });
            }
            return interaction.reply({ content: '🧺 Kho nông sản của bạn đang trống!', flags: MessageFlags.Ephemeral });
        }

        if (customId.startsWith('mikho_sell:')) {
            const sellBanInfo = isMinigameBanned(interaction.user.id);
            if (sellBanInfo) return interaction.reply({ content: '🚫 Bạn đang bị cấm minigame, không thể bán đồ!', flags: MessageFlags.Ephemeral });
            const tier = customId.split(':')[1];
            const result = sellArtifactsHelper(interaction.user, interaction.user.id, tier, interaction.guild?.id);
            return interaction.reply({ content: result.message, flags: MessageFlags.Ephemeral });
        }

        if (customId === 'shop_buy_plot') {
            const userData = getUserData(interaction.user.id);
            const farm = getFarmData(interaction.user.id);
            const nextPlot = farm.plots.length + 1;

            if (nextPlot > MAX_FARM_PLOTS) {
                return interaction.reply({ content: `❌ Bạn đã sở hữu tối đa **${MAX_FARM_PLOTS} ô đất**!`, flags: MessageFlags.Ephemeral });
            }

            const price = PLOT_UPGRADE_PRICES[nextPlot] || 50000;
            if (userData.balance < price) {
                return interaction.reply({ content: `❌ Bạn không đủ xu để mở rộng thêm Ô đất thứ ${nextPlot}! (Cần \`${price.toLocaleString()} xu\`, bạn có \`${userData.balance.toLocaleString()} xu\`)`, flags: MessageFlags.Ephemeral });
            }

            userData.balance -= price;
            farm.plotsCount = nextPlot;
            farm.plots.push({
                id: farm.plots.length,
                crop: null,
                waterCount: 0,
                plantedAt: null,
                lastWateredAt: null,
                withered: false
            });
            saveEconomy();

            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('farm_open_btn').setLabel('🌾 Vào Nông Trại Ngay').setStyle(ButtonStyle.Success)
            );

            return interaction.reply({
                content: `🎉 Chúc mừng bạn đã mở rộng thành công **Ô Đất Thứ ${nextPlot}** với giá \`${price.toLocaleString()} xu\`!\n🏡 Tổng số ô đất hiện tại: **${farm.plots.length}/${MAX_FARM_PLOTS} ô** | 💰 Số dư còn lại: \`${userData.balance.toLocaleString()} xu\``,
                components: [row],
                flags: MessageFlags.Ephemeral
            });
        }

        // ==========================================
        // 👤 XỬ LÝ NÚT PHÁT SINH TỪ HỒ SƠ (/profile)
        // ==========================================
        if (customId === 'profile_sell_ring') {
            const sellBanCheck = isMinigameBanned(interaction.user.id);
            if (sellBanCheck) return interaction.reply({ content: '🚫 Bạn đang bị cấm minigame, không thể bán đồ!', flags: MessageFlags.Ephemeral });
            const userData = getUserData(interaction.user.id);
            if (!userData.inventory || !userData.inventory.nhan_cuoi) {
                return interaction.reply({ content: '❌ Bạn không có nhẫn để bán!', flags: 64 });
            }
            // Bán một chiếc nhẫn và ghi nhận giao dịch trước khi lưu dữ liệu.
            userData.inventory.nhan_cuoi -= 1;
            if (userData.inventory.nhan_cuoi <= 0) delete userData.inventory.nhan_cuoi;
            userData.balance += 700000;
            recordEconomyIncome(interaction.user.id, guild.id, 700000, 'ban_nhan');
            addTransaction(interaction.user.id, 'in', 700000, 'Bán nhẫn cưới');
            saveEconomy();
            return interaction.reply({ content: '✅ Bạn đã bán nhẫn và thu lại **700,000 xu**!', flags: 64 });
        }
        if (customId === 'profile_sell_item') {
            const sellBanCheck = isMinigameBanned(interaction.user.id);
            if (sellBanCheck) return interaction.reply({ content: '🚫 Bạn đang bị cấm minigame, không thể bán đồ!', flags: MessageFlags.Ephemeral });
            const userData = getUserData(interaction.user.id);
            const inv = userData.inventory || {};
            
            const options = [];
            if (inv.nhan_cuoi) {
                options.push(
                    new StringSelectMenuOptionBuilder()
                        .setLabel('💍 Bán Nhẫn Cưới (700,000 Xu)')
                        .setValue('sell_ring')
                        .setDescription('Thu hồi 70% giá trị nhẫn cưới')
                );
            }
            const totalDoCo = (inv.do_co || 0) + (inv.do_co_2 || 0) + (inv.do_co_3 || 0) + (inv.do_co_4 || 0) + (inv.ve_chai || 0);
            if (totalDoCo > 0) {
                options.push(
                    new StringSelectMenuOptionBuilder()
                        .setLabel(`🏺 Bán Tất Cả Đồ Cổ & Vật Phẩm (x${totalDoCo})`)
                        .setValue('sell_doco')
                        .setDescription('Bán toàn bộ đồ cổ các loại & ve chai lấy xu')
                );
            }
            
            if (options.length === 0) {
                return interaction.reply({ content: '❌ Túi đồ của bạn không có vật phẩm nào có thể bán được!', flags: MessageFlags.Ephemeral });
            }
            
            const selectMenu = new StringSelectMenuBuilder()
                .setCustomId('sell_item_select')
                .setPlaceholder('Chọn vật phẩm muốn bán...')
                .addOptions(options);
                
            const row = new ActionRowBuilder().addComponents(selectMenu);
            return interaction.reply({ content: '🛒 **CHỢ ĐEN MINIBOT**\nHãy chọn vật phẩm bạn muốn bán lấy xu:', components: [row], flags: MessageFlags.Ephemeral });
        }

        if (customId === 'profile_shop') {
            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('buy_ring').setLabel('💍 Mua Nhẫn Cưới (1,000,000 Xu)').setStyle(ButtonStyle.Success)
            );
            const embed = new EmbedBuilder()
                .setTitle('🛒 Cửa Hàng Mini')
                .setDescription('Chào mừng đến với cửa hàng! Hiện tại có các mặt hàng sau:\n\n**💍 Nhẫn Cưới** - Giá: `1,000,000 Xu`\nDùng để cầu hôn bằng lệnh `mikethon @user`.\n\n**🖼️ Ảnh Bìa Profile** - Giá: `50,000 Xu`\nDùng lệnh `mibg` để đổi nền thẻ hồ sơ của bạn.')
                .setColor('#F1C40F')
                
            return interaction.reply({ embeds: [embed], components: [row], flags: MessageFlags.Ephemeral });
        }
        
        if (customId === 'buy_bg') {
            const userData = getUserData(interaction.user.id);
            if (userData.inventory && userData.inventory.bg_profile) {
                return interaction.reply({ content: '❌ Bạn đã sở hữu quyền đổi Background rồi!', flags: MessageFlags.Ephemeral });
            }
            if (userData.balance < 50000) {
                return interaction.reply({ content: '❌ Bạn không đủ 50,000 xu!', flags: MessageFlags.Ephemeral });
            }
            userData.balance -= 50000;
            if (!userData.inventory) userData.inventory = {};
            userData.inventory.bg_profile = 1;
            saveEconomy();
            return interaction.reply({ content: '✅ Bạn đã mua **Ảnh Bìa Profile**! Hãy dùng lệnh `mibg <link_ảnh>` để cài đặt nền cho thẻ hồ sơ của bạn.', flags: MessageFlags.Ephemeral });
        }
        
                if (customId === 'buy_cuoc') {
            const userData = getUserData(interaction.user.id);
            if (userData.balance < 50000) {
                return interaction.reply({ content: '❌ Bạn không đủ 50,000 xu để mua Cuốc!', flags: MessageFlags.Ephemeral });
            }
            userData.balance -= 50000;
            userData.cuoc_uses = (userData.cuoc_uses || 0) + 10;
            saveEconomy();
            return interaction.reply({ content: `✅ Bạn đã mua **⛏️ Cuốc** thành công! Cuốc hiện tại có **${userData.cuoc_uses} lần** sử dụng.\nHãy dùng lệnh \`mitimdo\` hoặc \`mitimnhanh\` để tìm đồ!`, flags: MessageFlags.Ephemeral });
        }

        if (customId === 'buy_fishing_rod') {
            const userData = getUserData(interaction.user.id);
            if (userData.balance < 50000) {
                return interaction.reply({ content: '❌ Bạn không đủ 50,000 xu để mua Cần Câu!', flags: MessageFlags.Ephemeral });
            }
            userData.balance -= 50000;
            userData.cancau_uses = (userData.cancau_uses || 0) + 10;
            saveEconomy();
            return interaction.reply({ content: `✅ Bạn đã mua **🎣 Cần Câu** thành công! Cần câu hiện tại có **${userData.cancau_uses} lần** sử dụng.\nHãy dùng lệnh \`micaoca\` hoặc \`/caoca\` để bắt cá nhé!`, flags: MessageFlags.Ephemeral });
        }

        if (customId.startsWith('pet_adopt_')) {
            const userData = getUserData(interaction.user.id);
            if (userData.pet) return interaction.reply({ content: '❌ Bạn đã có thú cưng rồi!', flags: MessageFlags.Ephemeral });
            
            const petType = customId.replace('pet_adopt_', '');
            const price = 2000000;
            
            if (userData.balance < price) return interaction.reply({ content: `❌ Bạn không đủ **${price.toLocaleString()} xu** để mua thú cưng!`, flags: MessageFlags.Ephemeral });
            
            userData.balance -= price;
            
            const petMap = {
                dog: { name: 'Cún', emoji: '🐶' },
                cat: { name: 'Miu', emoji: '🐱' },
                parrot: { name: 'Vẹt', emoji: '🦜' },
                rabbit: { name: 'Thỏ', emoji: '🐰' }
            };
            const pInfo = petMap[petType] || { name: 'Thú cưng', emoji: '🐾' };
            
            userData.pet = {
                type: petType,
                name: pInfo.name,
                emoji: pInfo.emoji,
                level: 1,
                xp: 0,
                hunger: 60,
                happiness: 60,
                lastDecay: Date.now(),
                lastFedAt: Date.now(),
                warningLevel: 0,
                alertGuildId: interaction.guild?.id || null,
                alertChannelId: interaction.channel?.id || null,
                petDmWarnings: 0
            };
            saveEconomy();

            const notice = `🎉 Chúc mừng bạn đã nhận nuôi thành công bé **${pInfo.emoji} ${pInfo.name}**! Hãy chăm sóc bé chu đáo nhé!`;
            return petPanels.update(interaction, notice).catch(() => {
                const respond = interaction.deferred ? 'followUp' : 'reply';
                return interaction[respond]({ content: `✅ Chúc mừng! Bạn đã nhận nuôi thành công bé **${pInfo.emoji} ${pInfo.name}**! Dùng lệnh \`mipet\` để xem và chăm sóc nhé.`, flags: MessageFlags.Ephemeral });
            });
        }

        // ==========================================
        // 🐾 XỬ LÝ NÚT CHĂM SÓC THÚ CƯNG TỰ ĐỘNG CẬP NHẬT TRẠNG THÁI REAL-TIME
        // ==========================================
        if (customId && (customId.startsWith('pet_feed') || customId.startsWith('pet_play') || customId.startsWith('pet_refresh') || customId.startsWith('pet_rename'))) {
            const ownerId = customId.includes(':') ? customId.split(':')[1] : null;
            if (ownerId && interaction.user.id !== ownerId) {
                return interaction.reply({ content: '❌ Đây không phải thú cưng của bạn! Hãy dùng lệnh `mipet` để xem và chăm sóc thú cưng của riêng bạn nhé.', flags: MessageFlags.Ephemeral });
            }

            const userData = getUserData(interaction.user.id);
            if (!userData.pet) return interaction.reply({ content: '❌ Bạn chưa có thú cưng! Hãy dùng `mipet` để nhận nuôi bé nhé.', flags: MessageFlags.Ephemeral });

            const pet = userData.pet;
            const petTargetChanged = pet.alertGuildId !== interaction.guild?.id || pet.alertChannelId !== interaction.channel?.id;
            pet.alertGuildId = interaction.guild?.id || null;
            pet.alertChannelId = interaction.channel?.id || null;
            if (petTargetChanged) saveEconomy();
            if (applyPetDecayRealtime(pet)) saveEconomy();

            // Nút Đổi Tên Thú Cưng (Hiện Modal)
            if (customId.startsWith('pet_rename')) {
                const modal = new ModalBuilder()
                    .setCustomId(`pet_modal_rename:${interaction.user.id}`)
                    .setTitle('✏️ Đổi Tên Thú Cưng');
                const nameInput = new TextInputBuilder()
                    .setCustomId('pet_name_input')
                    .setLabel('Tên mới cho bé thú cưng (tối đa 20 ký tự)')
                    .setStyle(TextInputStyle.Short)
                    .setMinLength(1)
                    .setMaxLength(20)
                    .setValue(pet.name || '')
                    .setRequired(true);
                modal.addComponents(new ActionRowBuilder().addComponents(nameInput));
                return interaction.showModal(modal);
            }

            // Nút Làm Mới Trạng Thái Real-Time
            if (customId.startsWith('pet_refresh')) {
                saveEconomy();
                const noticeMsg = `🔄 *Đã đồng bộ và làm mới trạng thái thú cưng theo thời gian thực!*`;
                return petPanels.update(interaction, noticeMsg).catch(() => null);
            }

            // Nút Cho Ăn (Tự động cập nhật giao diện)
            if (customId.startsWith('pet_feed')) {
                if (pet.hunger >= 100) {
                    return interaction.reply({ content: `❌ **${pet.name}** đã no căng bụng rồi (100/100), không thể ăn thêm!`, flags: MessageFlags.Ephemeral });
                }
                if (userData.balance < 10000) {
                    return interaction.reply({ content: '❌ Bạn không đủ **10,000 xu** trong ví để mua thức ăn cho bé!', flags: MessageFlags.Ephemeral });
                }
                userData.balance -= 10000;
                pet.hunger = Math.min(100, pet.hunger + 15);
                pet.xp += 15;
                pet.lastFedAt = Date.now();
                if (typeof advanceDailyQuest === 'function') advanceDailyQuest(interaction.user.id, 'feed', 1);
                pet.petDmWarnings = 0;
                if (Math.min(pet.hunger, pet.happiness) > 20) pet.warningLevel = 0;
                else if (Math.min(pet.hunger, pet.happiness) > 10) pet.warningLevel = 20;

                let levelUpMsg = '';
                while (pet.xp >= pet.level * 100) {
                    pet.xp -= pet.level * 100;
                    pet.level += 1;
                    levelUpMsg += `\n🎉 **${pet.emoji || '🐾'} ${pet.name} ĐÃ LÊN CẤP ${pet.level}!** 🌟`;
                }

                saveEconomy();
                const noticeMsg = `🍖 **${interaction.user.username}** vừa cho **${pet.name}** ăn no nê (-10,000 xu)! *(+15 Độ no, +15 XP)*${levelUpMsg}`;
                return petPanels.update(interaction, noticeMsg).catch(() => null);
            }

            // Nút Chơi Cùng (Tự động cập nhật giao diện)
            if (customId.startsWith('pet_play')) {
                if (pet.happiness >= 100) {
                    return interaction.reply({ content: `❌ **${pet.name}** đang cực kỳ vui vẻ rồi (100/100)!`, flags: MessageFlags.Ephemeral });
                }

                const now = Date.now();
                if (userData.cooldowns && userData.cooldowns.pet_play && now < userData.cooldowns.pet_play) {
                    const timeLeft = Math.ceil((userData.cooldowns.pet_play - now) / 1000);
                    return interaction.reply({ content: `⏳ **${pet.name}** đang nghỉ mệt một chút, vui lòng chờ **${timeLeft}s** nữa để chơi tiếp nhé!`, flags: MessageFlags.Ephemeral });
                }
                if (!userData.cooldowns) userData.cooldowns = {};
                userData.cooldowns.pet_play = now + 60000; // 60s cooldown

                pet.happiness = Math.min(100, pet.happiness + 15);
                pet.xp += 20;
                pet.petDmWarnings = 0;
                if (Math.min(pet.hunger, pet.happiness) > 20) pet.warningLevel = 0;
                else if (Math.min(pet.hunger, pet.happiness) > 10) pet.warningLevel = 20;

                let levelUpMsg = '';
                while (pet.xp >= pet.level * 100) {
                    pet.xp -= pet.level * 100;
                    pet.level += 1;
                    levelUpMsg += `\n🎉 **${pet.emoji || '🐾'} ${pet.name} ĐÃ LÊN CẤP ${pet.level}!** 🌟`;
                }

                saveEconomy();
                const noticeMsg = `🎾 **${interaction.user.username}** vừa chơi đùa vui vẻ cùng **${pet.name}**! *(+15 Vui vẻ, +20 XP)*${levelUpMsg}`;
                return petPanels.update(interaction, noticeMsg).catch(() => null);
            }
        }
        
        if (customId === 'buy_ring') {
            const userData = getUserData(user.id);
            if (userData.spouseId) {
                return interaction.reply({ content: '❌ Bạn đã kết hôn rồi, không thể mua thêm nhẫn!', flags: MessageFlags.Ephemeral });
            }
            if (userData.inventory && userData.inventory.nhan_cuoi >= 1) {
                return interaction.reply({ content: '❌ Bạn đã có Nhẫn Cưới trong túi đồ rồi, không cần mua thêm!', flags: MessageFlags.Ephemeral });
            }
            const price = 1000000;
            if (userData.balance < price) {
                return interaction.reply({ content: '❌ Bạn không đủ Xu để mua Nhẫn Cưới!', flags: MessageFlags.Ephemeral });
            }
            userData.balance -= price;
            if (!userData.inventory) userData.inventory = {};
            userData.inventory.nhan_cuoi = (userData.inventory.nhan_cuoi || 0) + 1;
            saveEconomy();
            return interaction.reply({ content: '✅ Bạn đã mua **💍 Nhẫn Cưới** thành công! Giờ bạn có thể dùng lệnh `mikethon @user` để cầu hôn.', flags: MessageFlags.Ephemeral });
        }
        // ==========================================
        // 🎵 XỬ LÝ NÚT ĐIỀU KHIỂN NGHE NHẠC
        // ==========================================
        if (customId.startsWith('music_')) {
            const mq = musicQueues.get(guild.id);
            if (!mq || !mq.current) {
                return interaction.reply(buildOwnershipRejectPayload('Không có nhạc đang phát', 'Hiện **không có bài hát nào** đang được phát để điều khiển.'));
            }

            const voiceChannel = member.voice?.channel;
            if (!voiceChannel || voiceChannel.id !== mq.voiceChannelId) {
                return interaction.reply(buildOwnershipRejectPayload('Sai kênh thoại', 'Bạn cần **ở cùng kênh thoại với bot** để điều khiển nhạc.'));
            }

            // ❤️ NÚT YÊU THÍCH — CÁ NHÂN mỗi người, KHÔNG áp ownership: bất kỳ ai cùng kênh thoại đều
            // được lưu/bỏ bài vào album yêu thích của RIÊNG họ. Xử lý TRƯỚC gate ownership bên dưới.
            if (customId === 'music_fav') {
                const nowFav = musicStore.toggleFavorite(user.id, mq.current);
                const total = musicStore.getFavorites(user.id).length;
                return interaction.reply(buildMusicNoticeEphemeral(
                    nowFav ? 'Đã thêm vào Yêu thích' : 'Đã bỏ khỏi Yêu thích',
                    (nowFav
                        ? `**${mq.current.title}** đã được lưu vào album yêu thích của bạn.`
                        : `**${mq.current.title}** đã được gỡ khỏi album yêu thích của bạn.`) +
                    `\n> Tổng số bài yêu thích: **${total}**\n-# Xem lại bằng lệnh \`/yeuthich\` hoặc \`miyt\`.`,
                    nowFav ? 0x57F287 : 0x99AAB5
                ));
            }

            // 🎤 LỜI BÀI HÁT — CÁ NHÂN (ephemeral), ai cùng kênh cũng xem được. Trước gate ownership.
            if (customId === 'music_lyrics') {
                await interaction.deferReply({ flags: MessageFlags.Ephemeral }).catch(() => null);
                const lyr = await fetchLyrics(mq.current);
                if (!lyr || (!lyr.plain && !lyr.synced)) {
                    return interaction.editReply(buildMusicNoticeEphemeral(
                        'Không tìm thấy lời',
                        `Không tìm được lời cho **${mq.current.title}**.\n> Thử \`/loibaihat tên_bài:tên nghệ sĩ - tên bài\`.`,
                        0xF1C40F
                    )).catch(() => null);
                }
                const heading = `${lyr.artistName ? lyr.artistName + ' — ' : ''}${lyr.trackName}`;
                const p = buildLyricsPayload(heading, lyr.plain || lyr.synced, 'Nguồn: lrclib.net');
                // buildLyricsPayload không kèm Ephemeral; editReply của defer ephemeral vẫn giữ ephemeral.
                return interaction.editReply({ components: p.components }).catch(() => null);
            }

            // ⏭️ VOTE-SKIP — xử lý TRƯỚC gate: người có quyền (DJ/owner/admin) skip NGAY; người thường
            // được BỎ PHIẾU, đủ quá bán số người nghe mới skip. Chống 1 người phá nhạc của cả phòng.
            if (customId === 'music_skip') {
                if (canControlMusic(guild.id, member, mq)) {
                    await interaction.deferUpdate().catch(() => null);
                    skipCurrentTrack(guild.id);
                    return;
                }
                // Người thường: bỏ phiếu
                if (!mq.skipVotes) mq.skipVotes = new Set();
                if (mq.skipVotes.has(user.id)) {
                    return interaction.reply(buildMusicNoticeEphemeral('Bạn đã bỏ phiếu rồi', 'Chờ thêm người khác cùng bỏ phiếu để bỏ qua bài này.', 0xF1C40F));
                }
                mq.skipVotes.add(user.id);
                const listeners = countListeners(guild, mq);
                const need = requiredSkipVotes(listeners);
                if (mq.skipVotes.size >= need) {
                    await interaction.reply(buildMusicNoticeEphemeral('Đủ phiếu — bỏ qua bài', `Đã đủ **${mq.skipVotes.size}/${need}** phiếu. Đang chuyển bài...`, 0x57F287)).catch(() => null);
                    skipCurrentTrack(guild.id);
                    return;
                }
                return interaction.reply(buildMusicNoticeEphemeral(
                    'Đã ghi nhận phiếu bỏ qua',
                    `Phiếu bỏ qua: **${mq.skipVotes.size}/${need}**.\n> Cần thêm **${need - mq.skipVotes.size}** phiếu nữa để bỏ qua **${mq.current.title}**.\n-# DJ hoặc người mở panel có thể bỏ qua ngay.`,
                    0x5865F2
                ));
            }

            // 🔒 QUYỀN ĐIỀU KHIỂN: nếu server đặt DJ role -> DJ + admin + owner panel đều điều khiển được;
            // nếu KHÔNG đặt DJ role -> chỉ người MỞ panel (giữ hành vi cũ). Xem canControlMusic.
            if (!canControlMusic(guild.id, member, mq)) {
                const cfg = musicStore.getGuildConfig(guild.id);
                const reason = cfg.djRoleId
                    ? `Server này đã đặt **DJ role** (<@&${cfg.djRoleId}>).\n> Chỉ **DJ**, quản trị viên, hoặc <@${mq.ownerId}> mới điều khiển được.`
                    : `Bảng điều khiển nhạc này do <@${mq.ownerId}> mở.\n> Chỉ **người mở panel** mới được bấm các nút điều khiển.`;
                return interaction.reply(buildOwnershipRejectPayload('Bạn không có quyền điều khiển', reason + `\n\n-# Bạn có thể tự mở panel riêng bằng lệnh \`/play\` hoặc \`miplay\`.`));
            }

            if (customId === 'music_autoplay') {
                mq.autoplay = !mq.autoplay;
                // Bật autoplay giữa lúc còn bài -> chưa cần làm gì; khi hết queue playNextTrack sẽ tự tìm radio.
                if (mq.autoplay && !mq.lastSeed && mq.current) mq.lastSeed = mq.current;
                persistSession(guild.id); // lưu để khôi phục đúng trạng thái sau restart
                await refreshMusicInteraction(interaction, mq).catch(() => null);
                return interaction.followUp(buildMusicNoticeEphemeral(
                    mq.autoplay ? 'Đã bật Autoplay radio' : 'Đã tắt Autoplay radio',
                    mq.autoplay
                        ? 'Khi hết hàng đợi, bot sẽ **tự phát các bài liên quan** dựa trên bài bạn đang nghe.'
                        : 'Bot sẽ **dừng** khi hết hàng đợi (không tự phát thêm).',
                    mq.autoplay ? 0x57F287 : 0x99AAB5
                )).catch(() => null);
            }

            if (customId === 'music_247') {
                mq.stay247 = !mq.stay247;
                persistSession(guild.id); // lưu để khôi phục đúng trạng thái sau restart
                await refreshMusicInteraction(interaction, mq).catch(() => null);
                return interaction.followUp(buildMusicNoticeEphemeral(
                    mq.stay247 ? 'Đã bật chế độ 24/7' : 'Đã tắt chế độ 24/7',
                    mq.stay247
                        ? 'Bot sẽ **ở lại kênh thoại** kể cả khi không còn ai nghe hoặc hết bài.'
                        : 'Bot sẽ **tự rời kênh** khi không còn ai nghe hoặc sau 2 phút hết bài.',
                    mq.stay247 ? 0x57F287 : 0x99AAB5
                )).catch(() => null);
            }

            if (customId === 'music_effect') {
                if (!mq.current) return interaction.reply(buildMusicNoticeEphemeral('Không có bài đang phát', 'Hãy phát một bài trước khi chọn hiệu ứng.'));
                return interaction.reply(buildEffectsPayload(mq.effect || 'none'));
            }

            if (customId === 'music_pauseresume') {
                if (mq.player.state.status === voiceLib.AudioPlayerStatus.Playing) mq.player.pause();
                else if (mq.player.state.status === voiceLib.AudioPlayerStatus.Paused) mq.player.unpause();
                return refreshMusicInteraction(interaction, mq).catch(() => null);
            }

            // (music_skip đã xử lý TRƯỚC gate — vote-skip)

            if (customId === 'music_stop') {
                // Ghi nhớ bài cuối để hiển thị trong thông báo, rồi XÓA mq khỏi Map TRƯỚC.
                // Xóa trước để listener Idle (player.stop() bên dưới kích hoạt) thấy mq đã mất
                // và KHÔNG chen playNextTrack ghi đè lên thông báo "Đã dừng".
                const lastTrack = mq.current;
                const byUser = `<@${user.id}>`;
                // Tăng "thế hệ phát" để lần playNextTrack đang chờ tải (await demuxProbe/ffmpeg) thấy genId
                // lệch mà thoát sạch, thay vì phát tiếp rồi ghi đè tin "Đã dừng" bằng panel "Đang phát".
                mq.playGeneration = (mq.playGeneration || 0) + 1;
                musicQueues.delete(guild.id);
                musicStore.clearSession(guild.id); // dừng thủ công -> không khôi phục sau restart

                // Xác nhận ngay trước khi dọn tài nguyên và chờ hàng ghi REST.
                await interaction.deferUpdate().catch(() => null);

                // Dọn tài nguyên SAU, mỗi bước bọc try/catch để lỗi 1 bước không chặn các bước khác.
                mq.queue = [];
                mq.loop = 'off';
                if (mq.idleTimeout) { try { clearTimeout(mq.idleTimeout); } catch { /* bỏ qua */ } }
                try { stopProgressUpdater(mq); } catch { /* bỏ qua */ }
                try { killCurrentProcess(mq); } catch { /* bỏ qua */ }
                try { mq.player.stop(); } catch { /* bỏ qua */ }
                try {
                    if (mq.connection && mq.connection.state.status !== voiceLib.VoiceConnectionStatus.Destroyed) {
                        mq.connection.destroy();
                    }
                } catch { /* connection có thể đã bị destroy bởi Disconnected handler */ }
                const stopPayload = buildMusicStopPayload(lastTrack, byUser);
                await writeMusicPanel.finish(mq, stopPayload, {
                    isCurrent: () => {
                        const active = musicQueues.get(guild.id)?.nowPlayingMessage;
                        return !active || (active.id ? active.id !== mq.nowPlayingMessage?.id : active !== mq.nowPlayingMessage);
                    }
                }).catch(() => null);
                if (interaction.message?.id !== mq.nowPlayingMessage?.id) await interaction.editReply(stopPayload).catch(() => null);
                return;
            }

            if (customId === 'music_loop') {
                mq.loop = mq.loop === 'off' ? 'track' : (mq.loop === 'track' ? 'queue' : 'off');
                persistSession(guild.id); // lưu chế độ lặp để khôi phục đúng sau restart
                return refreshMusicInteraction(interaction, mq).catch(() => null);
            }

            if (customId === 'music_volup' || customId === 'music_voldown') {
                const delta = customId === 'music_volup' ? 0.1 : -0.1;
                mq.volume = Math.max(0, Math.min(1.5, Math.round((mq.volume + delta) * 100) / 100));
                // inlineVolume LUÔN bật (xem playNextTrack) -> chỉnh âm lượng TỨC THÌ, không phát lại bài.
                if (mq.currentResource?.volume) mq.currentResource.volume.setVolume(mq.volume);
                persistSession(guild.id); // lưu âm lượng để khôi phục đúng sau restart
                return refreshMusicInteraction(interaction, mq).catch(() => null);
            }

            if (customId === 'music_queue') {
                // defer NGAY để không lỡ cửa sổ ack 3 giây (chính là lỗi "Ứng dụng không phản hồi"
                // khi bấm nút Hàng đợi lúc event loop đang bận xử lý lỗi/tải nhạc).
                await interaction.deferReply({ flags: MessageFlags.Ephemeral }).catch(() => null);
                if (mq.queue.length === 0) {
                    return interaction.editReply({
                        embeds: [buildMusicNoticeContainer('Hàng đợi trống', 'Hiện **không có bài nào** trong hàng đợi tiếp theo.')]
                    }).catch(() => null);
                }
                return interaction.editReply({
                    components: [
                        buildMusicNoticeContainer('Hàng đợi tiếp theo', buildQueueListText(mq)),
                        ...buildQueueRemoveRow(mq)
                    ]
                }).catch(() => null);
            }

            // ⏪⏩ TUA NHANH ±10s — phát lại bài hiện tại từ vị trí mới (giữ hiệu ứng đang áp).
            if (customId === 'music_seekback' || customId === 'music_seekfwd') {
                const cur = getPlaybackSec(mq);
                const total = mq.current.duration || 0;
                let target = customId === 'music_seekfwd' ? cur + 10 : cur - 10;
                target = Math.max(0, target);
                // Tua tới >= độ dài -> bỏ qua bài luôn cho tự nhiên
                if (total > 0 && target >= total) {
                    await interaction.deferUpdate().catch(() => null);
                    skipCurrentTrack(guild.id);
                    return;
                }
                await interaction.deferUpdate().catch(() => null);
                const playback = await playNextTrack(guild.id, { replayCurrent: true, seekSec: target, effectKey: mq.effect || 'none' });
                if (playback?.error) return interaction.followUp({ content: playback.error, flags: MessageFlags.Ephemeral }).catch(() => null);
                // Re-fetch sau await: bài có thể đã kết thúc / bot rời kênh (mq bị xoá) trong lúc chờ.
                const mqAfterSeek = musicQueues.get(guild.id);
                if (mqAfterSeek?.current && mqAfterSeek.nowPlayingMessage) {
                    refreshMusicPanel(mqAfterSeek).catch(() => null);
                }
                return;
            }

            // ↺ PHÁT LẠI TỪ ĐẦU bài hiện tại
            if (customId === 'music_restart') {
                await interaction.deferUpdate().catch(() => null);
                const playback = await playNextTrack(guild.id, { replayCurrent: true, seekSec: 0, effectKey: mq.effect || 'none' });
                if (playback?.error) return interaction.followUp({ content: playback.error, flags: MessageFlags.Ephemeral }).catch(() => null);
                // Re-fetch sau await: bài có thể đã kết thúc / bot rời kênh (mq bị xoá) trong lúc chờ.
                const mqAfterRestart = musicQueues.get(guild.id);
                if (mqAfterRestart?.current && mqAfterRestart.nowPlayingMessage) {
                    refreshMusicPanel(mqAfterRestart).catch(() => null);
                }
                return;
            }

            // 🔀 XÁO TRỘN hàng đợi (Fisher-Yates), không đụng bài đang phát
            if (customId === 'music_shuffle') {
                if (mq.queue.length < 2) {
                    return interaction.reply(buildMusicNoticeEphemeral('Không đủ bài để xáo', 'Cần ít nhất **2 bài** trong hàng đợi để xáo trộn.', 0xF1C40F));
                }
                for (let i = mq.queue.length - 1; i > 0; i--) {
                    const j = Math.floor(Math.random() * (i + 1));
                    [mq.queue[i], mq.queue[j]] = [mq.queue[j], mq.queue[i]];
                }
                persistSession(guild.id);
                await refreshMusicInteraction(interaction, mq).catch(() => null);
                return interaction.followUp(buildMusicNoticeEphemeral('Đã xáo trộn hàng đợi', `**${mq.queue.length} bài** trong hàng đợi đã được xáo trộn ngẫu nhiên.`, 0x57F287)).catch(() => null);
            }

            // 🗑 XÓA SẠCH hàng đợi (giữ bài đang phát)
            if (customId === 'music_clearqueue') {
                const removed = mq.queue.length;
                if (removed === 0) {
                    return interaction.reply(buildMusicNoticeEphemeral('Hàng đợi đã trống', 'Không có bài nào trong hàng đợi để xóa.', 0x99AAB5));
                }
                mq.queue = [];
                persistSession(guild.id);
                await refreshMusicInteraction(interaction, mq).catch(() => null);
                return interaction.followUp(buildMusicNoticeEphemeral('Đã xóa hàng đợi', `Đã xóa **${removed} bài** khỏi hàng đợi. Bài đang phát vẫn tiếp tục.`, 0x99AAB5)).catch(() => null);
            }
        }

        // ==========================================
        // 🃏 XỬ LÝ NÚT BLACKJACK (Rút / Dừng / Nhân đôi)
        // ==========================================
        if (customId.startsWith('bj_')) {
            const parts = customId.split('_'); // ['bj', action, userId]
            const action = parts[1];
            const ownerId = parts.slice(2).join('_');

            if (user.id !== ownerId) {
                return interaction.reply({ content: '❌ Đây không phải ván Blackjack của bạn!', flags: MessageFlags.Ephemeral });
            }

            const banInfo = isMinigameBanned(user.id);
            if (banInfo) {
                blackjackGames.delete(ownerId);
                return interaction.reply({ 
                    content: `🚫 **BẠN ĐÃ BỊ CẤM CHƠI MINIGAME!**\n📝 **Lý do:** ${banInfo.reason || 'Vi phạm quy định'}`, 
                    flags: MessageFlags.Ephemeral 
                });
            }

            const game = blackjackGames.get(ownerId);
            if (!game || game.message?.id !== interaction.message.id) {
                return interaction.reply({ content: '❌ Ván này đã kết thúc hoặc không còn tồn tại.', flags: MessageFlags.Ephemeral }).catch(() => null);
            }

            if (game.timeoutHandle) clearTimeout(game.timeoutHandle);

            if (action === 'hit') {
                game.playerHand.push(bjDraw(game.deck));
                const val = bjHandValue(game.playerHand);

                if (val > 21) {
                    await interaction.deferUpdate().catch(() => null);
                    return bjEndGame(game, interaction.message, 'lose');
                }
                
                if (game.playerHand.length === 5) {
                    await interaction.deferUpdate().catch(() => null);
                    return bjEndGame(game, interaction.message, 'ngulinh');
                }
                
                if (val === 21) {
                    await interaction.deferUpdate().catch(() => null);
                    return bjEndGame(game, interaction.message, null);
                }

                await interaction.update(bjBuildPayload(game)).catch(() => null);
                game.timeoutHandle = setTimeout(() => { bjEndGame(game, interaction.message).catch(() => null); }, 60_000);
                return;
            }

            if (action === 'stand') {
                await interaction.deferUpdate().catch(() => null);
                const val = bjHandValue(game.playerHand);
                if (val < 15) {
                    return bjEndGame(game, interaction.message, 'penalty');
                }
                return bjEndGame(game, interaction.message);
            }

            if (action === 'double') {
                const userData = getUserData(ownerId);
                if (userData.balance < game.totalBet) {
                    game.timeoutHandle = setTimeout(() => { bjEndGame(game, interaction.message).catch(() => null); }, 60_000);
                    return interaction.reply({ content: `❌ Không đủ xu để nhân đôi cược! Số dư: **${userData.balance.toLocaleString()} xu**`, flags: MessageFlags.Ephemeral });
                }
                userData.balance -= game.totalBet;
                game.totalBet *= 2;
                game.doubled = true;
                saveEconomy();

                game.playerHand.push(bjDraw(game.deck));
                const val = bjHandValue(game.playerHand);
                await interaction.deferUpdate().catch(() => null);
                return bjEndGame(game, interaction.message, val > 21 ? 'lose' : null);
            }
        }

        // ==========================================
        // ⛏️ XỬ LÝ NÚT MINIGAME ĐÀO KIM CƯƠNG (CHUẨN OWO BOT)
        // ==========================================
        if (customId && (customId.startsWith('mine_tile_') || customId.startsWith('mine_cashout_'))) {
            const game = diamondMineGames.get(user.id);
            if (!game || !customId.includes(game.id)) {
                return interaction.reply({ content: '❌ Ván đào kim cương này đã kết thúc hoặc không phải của bạn!', flags: MessageFlags.Ephemeral });
            }

            const banInfo = isMinigameBanned(user.id);
            if (banInfo) {
                diamondMineGames.delete(user.id);
                return interaction.reply({ content: `🚫 **BẠN ĐÃ BỊ CẤM CHƠI MINIGAME!**\n📝 **Lý do:** ${banInfo.reason || 'Vi phạm quy định'}`, flags: MessageFlags.Ephemeral });
            }

            if (game.isGameOver) {
                return interaction.deferUpdate().catch(() => null);
            }

            if (game.timeoutHandle) clearTimeout(game.timeoutHandle);
            const currentGuildId = guild ? guild.id : (game ? game.guildId : null);

            // Nút Rút Tiền (Cash Out)
            if (customId.startsWith('mine_cashout_')) {
                if (game.diamondsFound === 0) {
                    return interaction.reply({ content: '❌ Bạn chưa đào được viên kim cương nào để rút tiền!', flags: MessageFlags.Ephemeral });
                }
                game.isGameOver = true;
                diamondMineGames.delete(user.id);

                const winAmount = game.currentCashOut;
                const profit = winAmount - game.bet;
                const userData = getUserData(user.id);
                userData.balance += winAmount;
                if (profit > 0 && currentGuildId) {
                    recordEconomyIncome(user.id, currentGuildId, profit, 'diamond_mine_win');
                    addTransaction(user.id, 'in', profit, 'Thắng đào kim cương (Cash Out)');
                }
                saveEconomy();

                const cashoutEmbed = buildMineEmbed(game, 'cashed_out');
                return interaction.update({ embeds: [cashoutEmbed], components: buildMineGridRows(game) }).catch(() => null);
            }

            // Bấm vào 1 ô đất để đào
            if (customId.startsWith('mine_tile_')) {
                const parts = customId.split('_');
                const idx = parseInt(parts[parts.length - 1], 10);
                const tile = game.grid[idx];
                if (!tile || tile.clicked) {
                    return interaction.deferUpdate().catch(() => null);
                }

                tile.clicked = true;

                // TRÚNG BOM 💥
                if (tile.type === 'bomb') {
                    game.isGameOver = true;
                    game.touchedMineIdx = idx;
                    diamondMineGames.delete(user.id);

                    if (currentGuildId) {
                        addTransaction(user.id, 'out', game.bet, 'Thua đào kim cương (trúng bom)');
                    }
                    saveEconomy();

                    const bombEmbed = buildMineEmbed(game, 'touched_mine');
                    return interaction.update({ embeds: [bombEmbed], components: buildMineGridRows(game) }).catch(() => null);
                }

                // TRÚNG KIM CƯƠNG 💎
                game.diamondsFound++;
                game.currentMultiplier = calculateMinesMultiplier(game.diamondsFound, game.minesCount);
                game.currentCashOut = Math.round(game.bet * game.currentMultiplier);

                // NẾU ĐÀO ĐƯỢC TẤT CẢ KIM CƯƠNG -> CLEAR BÀN / JACKPOT!
                if (game.diamondsFound >= game.diamondsTotal) {
                    game.isGameOver = true;
                    diamondMineGames.delete(user.id);

                    const winAmount = game.currentCashOut;
                    const profit = winAmount - game.bet;
                    const userData = getUserData(user.id);
                    userData.balance += winAmount;
                    if (currentGuildId) {
                        recordEconomyIncome(user.id, currentGuildId, profit, 'diamond_mine_jackpot');
                        addTransaction(user.id, 'in', profit, 'Thắng JACKPOT đào kim cương');
                    }
                    saveEconomy();

                    const jackpotEmbed = buildMineEmbed(game, 'cleared');
                    return interaction.update({ embeds: [jackpotEmbed], components: buildMineGridRows(game) }).catch(() => null);
                }

                // Tiếp tục đào
                game.nextMultiplier = calculateMinesMultiplier(game.diamondsFound + 1, game.minesCount);
                game.nextCashOut = Math.round(game.bet * game.nextMultiplier);

                game.timeoutHandle = setTimeout(async () => {
                    if (diamondMineGames.get(user.id) === game) {
                        diamondMineGames.delete(user.id);
                        game.isGameOver = true;
                        const autoWin = game.currentCashOut;
                        const uData = getUserData(user.id);
                        uData.balance += autoWin;
                        saveEconomy();
                        const timeEmbed = buildMineEmbed(game, 'cashed_out');
                        await interaction.message.edit({ embeds: [timeEmbed], components: buildMineGridRows(game) }).catch(() => null);
                    }
                }, 60_000);

                const nextEmbed = buildMineEmbed(game, 'playing');
                return interaction.update({ embeds: [nextEmbed], components: buildMineGridRows(game) }).catch(() => null);
            }
        }

        // ==========================================
        // 🎴 XỬ LÝ NÚT MINIGAME CAO THẤP (HI-LO)
        // ==========================================
        if (customId === 'hilo_higher' || customId === 'hilo_lower' || customId === 'hilo_cashout') {
            const game = highLowGames.get(user.id);
            if (!game || game.message?.id !== interaction.message.id) {
                return interaction.reply({ content: '❌ Ván bài Cao Thấp này đã kết thúc hoặc không phải của bạn!', flags: MessageFlags.Ephemeral });
            }

            const banInfo = isMinigameBanned(user.id);
            if (banInfo) {
                highLowGames.delete(user.id);
                return interaction.reply({ content: `🚫 **BẠN ĐÃ BỊ CẤM CHƠI MINIGAME!**\n📝 **Lý do:** ${banInfo.reason || 'Vi phạm quy định'}`, flags: MessageFlags.Ephemeral });
            }

            if (game.timeoutHandle) clearTimeout(game.timeoutHandle);

            // Nút Rút Tiền (Cashout)
            if (customId === 'hilo_cashout') {
                if (game.streak === 0) {
                    return interaction.reply({ content: '❌ Bạn cần đoán đúng ít nhất 1 lần để có thể rút tiền!', flags: MessageFlags.Ephemeral });
                }
                const settled = settleHiLoGame(game);
                if (!settled) return interaction.reply({ content: '❌ Ván này đã được chốt rồi.', flags: MessageFlags.Ephemeral });

                const cashoutEmbed = buildHiLoEmbed(game, `🎉 **RÚT TIỀN THÀNH CÔNG!**\nBạn đã chốt thưởng với chuỗi **${game.streak} lần đoán đúng** và thu về **+${settled.winAmount.toLocaleString()} xu** (x${game.currentMultiplier.toFixed(2)})!\n💰 Số dư mới: **${settled.userData.balance.toLocaleString()} xu**`, 0x2ECC71);
                return interaction.update({ embeds: [cashoutEmbed], components: [] }).catch(() => null);
            }

            // Đoán Cao Hơn hoặc Thấp Hơn
            if (game.maxReached) {
                return interaction.reply({ content: '✅ Bạn đã đạt mức thưởng tối đa. Hãy bấm **Rút Tiền** để chốt ván.', flags: MessageFlags.Ephemeral });
            }
            const choice = customId === 'hilo_higher' ? 'higher' : 'lower';
            const nextCard = hiloDraw(game.deck);
            const prevCard = game.currentCard;
            game.history.push(nextCard.label);

            // Trường hợp BẰNG ĐIỂM (TIE)
            if (nextCard.v === prevCard.v) {
                game.currentCard = nextCard;
                const tieEmbed = buildHiLoEmbed(game, `🤝 **HÒA! BẰNG ĐIỂM (${nextCard.label})!**\nCả 2 lá đều có giá trị **${nextCard.v}**. Giữ nguyên hệ số và bạn được đoán tiếp!`, 0xF1C40F);
                scheduleHiLoTimeout(game, interaction.message);
                return interaction.update({ embeds: [tieEmbed], components: buildHiLoControls(game) }).catch(() => null);
            }

            const isWin = (choice === 'higher' && nextCard.v > prevCard.v) ||
                          (choice === 'lower' && nextCard.v < prevCard.v);

            // ĐOÁN SAI -> THUA CUỘC
            if (!isWin) {
                highLowGames.delete(user.id);
                addTransaction(user.id, 'out', game.bet, 'Thua Cao Thấp (Hi-Lo)');
                saveEconomy();

                const choiceText = choice === 'higher' ? 'Cao Hơn 🔺' : 'Thấp Hơn 🔻';
                game.currentCard = nextCard;
                const loseEmbed = buildHiLoEmbed(game, `💀 **RẤT TIẾC! ĐOÁN SAI!**\nBạn chọn **${choiceText}**, nhưng lá bài rút ra là **[ ${nextCard.label} ]** (${nextCard.v} điểm so với ${prevCard.v} điểm)!\nMất toàn bộ **${game.bet.toLocaleString()} xu** cược.`, 0xE74C3C);
                return interaction.update({ embeds: [loseEmbed], components: [] }).catch(() => null);
            }

            // ĐOÁN ĐÚNG -> TĂNG STREAK & HỆ SỐ
            game.streak++;
            game.currentCard = nextCard;
            game.currentMultiplier = HILO_MULTIPLIERS[Math.min(game.streak, HILO_MULTIPLIERS.length - 1)];
            game.maxReached = game.streak >= HILO_MULTIPLIERS.length - 1;

            const nextWin = Math.floor(game.bet * game.currentMultiplier);
            const winEmbed = buildHiLoEmbed(game, game.maxReached
                ? `🎯 **CHÍNH XÁC!** Bạn đã đạt mức thưởng tối đa **${nextWin.toLocaleString()} xu**. Các lượt đoán đã dừng, hãy bấm **Rút Tiền** để chốt.`
                : `🎯 **CHÍNH XÁC! LÁ TIẾP THEO LÀ [ ${nextCard.label} ]!**\nChuỗi đoán đúng tăng lên **${game.streak} ván** (Hệ số: **x${game.currentMultiplier.toFixed(2)}**).\nTiền thưởng hiện tại: **+${nextWin.toLocaleString()} xu**!\nBạn muốn đoán tiếp hay **Rút Tiền**?`, 0x57F287);

            scheduleHiLoTimeout(game, interaction.message);

            return interaction.update({ embeds: [winEmbed], components: buildHiLoControls(game) }).catch(() => null);
        }

        // Nút End sớm Giveaway (chỉ admin)
        if (customId.startsWith('giveaway_end_')) {
            if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
                return interaction.reply({ content: '🚫 Chỉ admin (quyền Manage Server) mới có thể kết thúc giveaway sớm.', flags: MessageFlags.Ephemeral });
            }

            const msgId = customId.replace('giveaway_end_', '');
            const g = gConfig.giveaways?.[msgId];
            if (!g) return interaction.reply({ content: '❌ Không tìm thấy dữ liệu giveaway.', flags: MessageFlags.Ephemeral });
            if (g.ended) return interaction.reply({ content: '🏁 Giveaway này đã kết thúc rồi.', flags: MessageFlags.Ephemeral });

            // Dừng timer
            if (giveawayTimers.has(msgId)) {
                clearInterval(giveawayTimers.get(msgId));
                giveawayTimers.delete(msgId);
            }

            g.ended = true;
            g.endTime = Date.now(); // Ghi lại thời điểm kết thúc thực
            saveConfig();

            const giveChan = guild.channels.cache.get(gConfig.giveawayChannelId);
            if (giveChan) await updateGiveawayEmbed(giveChan, msgId, g, true);

            const parts = g.participants || [];
            if (parts.length === 0) {
                await interaction.channel.send({ content: `🎉 **Giveaway "${g.title}" đã bị kết thúc sớm bởi ${interaction.user.username}!**\n😔 Không có ai tham gia.` }).catch(() => null);
            } else {
                const winnerIds = [...parts].sort(() => Math.random() - 0.5).slice(0, Math.min(g.winners, parts.length));
                await interaction.channel.send({ content: `🎉 **Giveaway "${g.title}" đã bị kết thúc sớm bởi ${interaction.user.username}!**\n🏆 Người thắng: ${winnerIds.map(id => `<@${id}>`).join(', ')}\n🎁 Phần thưởng: **${g.prize}**\n\nChúc mừng! 🎊`, allowedMentions: { parse: [], users: winnerIds } }).catch(() => null);
            }

            return interaction.reply({ content: `✅ Đã kết thúc giveaway **"${g.title}"** sớm.`, flags: MessageFlags.Ephemeral });
        }

        // Nút Reroll Giveaway (chỉ admin)
        if (customId.startsWith('giveaway_reroll_')) {
            if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
                return interaction.reply({ content: '🚫 Chỉ admin (quyền Manage Server) mới có thể reroll giveaway.', flags: MessageFlags.Ephemeral });
            }

            const msgId = customId.replace('giveaway_reroll_', '');
            const g = gConfig.giveaways?.[msgId];
            if (!g) return interaction.reply({ content: '❌ Không tìm thấy dữ liệu giveaway.', flags: MessageFlags.Ephemeral });
            if (!g.ended) return interaction.reply({ content: '⚠️ Giveaway chưa kết thúc, không thể reroll.', flags: MessageFlags.Ephemeral });

            const parts = g.participants || [];
            if (parts.length === 0) {
                return interaction.reply({ content: '😔 Không có ai tham gia giveaway này để reroll.', flags: MessageFlags.Ephemeral });
            }

            const winnerIds = [...parts].sort(() => Math.random() - 0.5).slice(0, Math.min(g.winners, parts.length));
            await interaction.channel.send({
                content: `🎲 **Reroll Giveaway "${g.title}"!**\n🏆 Người thắng mới: ${winnerIds.map(id => `<@${id}>`).join(', ')}\n🎁 Phần thưởng: **${g.prize}**\n\nChúc mừng! 🎊`,
                allowedMentions: { parse: [], users: winnerIds }
            }).catch(() => null);

            return interaction.reply({ content: `✅ Đã reroll thành công!`, flags: MessageFlags.Ephemeral });
        }

        // Nút tham gia Giveaway
        if (customId.startsWith('giveaway_join_')) {
            const msgId = customId.replace('giveaway_join_', '');
            const g = gConfig.giveaways?.[msgId];

            if (!g) return interaction.reply({ content: '❌ Không tìm thấy dữ liệu giveaway này.', flags: MessageFlags.Ephemeral });
            if (g.ended) return interaction.reply({ content: '🏁 Giveaway này đã kết thúc rồi!', flags: MessageFlags.Ephemeral });

            if (!g.participants) g.participants = [];

            if (g.participants.includes(user.id)) {
                // Rút khỏi giveaway
                g.participants = g.participants.filter(id => id !== user.id);
                saveConfig();
                const giveChan = guild.channels.cache.get(gConfig.giveawayChannelId);
                if (giveChan) await updateGiveawayEmbed(giveChan, msgId, g, false);
                return interaction.reply({ content: '↩️ Bạn đã **rút khỏi** giveaway này.', flags: MessageFlags.Ephemeral });
            }

            g.participants.push(user.id);
            saveConfig();
            const giveChan = guild.channels.cache.get(gConfig.giveawayChannelId);
            if (giveChan) await updateGiveawayEmbed(giveChan, msgId, g, false);
            return interaction.reply({ content: `✅ Bạn đã **tham gia** giveaway **"${g.title}"** thành công!\n🎁 Phần thưởng: **${g.prize}**\n⏳ Kết thúc lúc: ${formatTimeVN(g.endTime)}\n\n*(Bấm lại nút để rút khỏi giveaway)*`, flags: MessageFlags.Ephemeral });
        }

        // ==========================================
        // ⚠️ XỬ LÝ NÚT XÁC NHẬN / HỦY RESET XÁC THỰC TOÀN SERVER (/resetverify-all)
        // ==========================================
        if (customId.startsWith('mimi:verify:confirm_reset:') || customId.startsWith('mimi:verify:cancel_reset:')) {
            const parts = customId.split(':');
            const action = parts[2]; // confirm_reset | cancel_reset
            const ownerId = parts[3];

            // Chỉ người mở phiên xác nhận mới được thao tác
            if (user.id !== ownerId) {
                return interaction.reply({ content: '🚫 Chỉ **người khởi tạo lệnh** mới có thể xác nhận hoặc hủy thao tác này.', flags: MessageFlags.Ephemeral });
            }

            if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator) && interaction.user.id !== OWNER_ID) {
                return interaction.reply({ content: '🚫 Bạn không còn quyền Administrator để thực hiện thao tác này.', flags: MessageFlags.Ephemeral });
            }

            if (action === 'cancel_reset') {
                return interaction.update({
                    content: '✅ **Đã hủy thao tác reset xác thực.** Không có thay đổi nào được thực hiện.',
                    embeds: [],
                    components: []
                }).catch(() => null);
            }

            // action === 'confirm_reset'
            await interaction.update({
                content: '⏳ **Đang tiến hành reset xác thực toàn server...**\nVui lòng chờ trong giây lát.',
                embeds: [],
                components: []
            }).catch(() => null);

            const unverifiedRole = gConfig.unverifiedRoleId ? guild.roles.cache.get(gConfig.unverifiedRoleId) : guild.roles.cache.find(r => r.name === '🔒 Chưa Xác Thực' || r.name === 'Chưa Xác Thực');
            const verifiedRole = gConfig.verifiedRoleId ? guild.roles.cache.get(gConfig.verifiedRoleId) : guild.roles.cache.find(r => r.name === '✅ Đã Xác Thực' || r.name === 'Đã Xác Thực');

            if (!verifiedRole || !unverifiedRole) {
                return interaction.editReply({ content: '❌ Hệ thống xác thực chưa được cài đặt đầy đủ role trên server này. Dùng `/setupverify` trước.' }).catch(() => null);
            }

            await guild.members.fetch().catch(() => null);
            const targetMembers = guild.members.cache.filter(m => !m.user.bot && m.roles.cache.has(verifiedRole.id));

            let success = 0;
            let failed = 0;
            for (const [, m] of targetMembers) {
                try {
                    await m.roles.remove(verifiedRole.id);
                    if (!m.roles.cache.has(unverifiedRole.id)) {
                        await m.roles.add(unverifiedRole.id);
                    }
                    success++;
                } catch (err) {
                    failed++;
                }
            }

            // Nếu đang bật chế độ xác thực 24h thì xóa danh sách đã xác thực hôm nay
            if (gConfig.verifyDailyMode && gConfig.verifyDailyMembers) {
                gConfig.verifyDailyMembers = {};
                saveConfig();
            }

            return interaction.editReply({
                content: `✅ **Đã reset xác thực toàn server hoàn tất!**\n` +
                    `• Thành công: **${success}** người\n` +
                    (failed > 0 ? `• Thất bại: **${failed}** người (có thể do role bot thấp hơn hoặc lỗi Discord)\n` : '') +
                    `Các thành viên cần **xác thực lại** để tiếp tục truy cập server.`
            }).catch(() => null);
        }

        if (customId === 'verify_btn' || customId.startsWith('mimi:verify:btn')) {
            if (!gConfig.isVerifySetup) {
                return interaction.reply({ content: '🔒 Hệ thống xác thực hiện đã được quản trị viên tắt.', flags: MessageFlags.Ephemeral });
            }

            const unverifiedRole = gConfig.unverifiedRoleId ? guild.roles.cache.get(gConfig.unverifiedRoleId) : guild.roles.cache.find(r => r.name === '🔒 Chưa Xác Thực' || r.name === 'Chưa Xác Thực');
            const verifiedRole = gConfig.verifiedRoleId ? guild.roles.cache.get(gConfig.verifiedRoleId) : guild.roles.cache.find(r => r.name === '✅ Đã Xác Thực' || r.name === 'Đã Xác Thực');

            if (!verifiedRole) {
                return interaction.reply({ 
                    content: '❌ Mimi chưa thể hoàn tất xác thực vì không tìm thấy vai trò **Đã Xác Thực**.\nVui lòng báo quản trị viên kiểm tra lại cài đặt.\n\nMã lỗi: `MIMI-VERIFY-ROLE-001`', flags: MessageFlags.Ephemeral 
                });
            }

            const me = guild.members.me;
            if (!me || !me.permissions.has(PermissionFlagsBits.ManageRoles)) {
                return interaction.reply({ 
                    content: '❌ Mimi chưa thể hoàn tất xác thực vì thiếu quyền **Manage Roles** (Quản lý vai trò).\nVui lòng báo quản trị viên kiểm tra thứ tự role của Bot.\n\nMã lỗi: `MIMI-VERIFY-ROLE-002`', flags: MessageFlags.Ephemeral 
                });
            }

            if (me.roles.highest.position <= verifiedRole.position || (unverifiedRole && me.roles.highest.position <= unverifiedRole.position)) {
                return interaction.reply({ 
                    content: '❌ Mimi chưa thể hoàn tất xác thực vì vị trí Role của Bot nằm **thấp hơn** Role xác thực.\nVui lòng báo quản trị viên kéo Role của Bot lên vị trí cao hơn.\n\nMã lỗi: `MIMI-VERIFY-ROLE-002`', flags: MessageFlags.Ephemeral 
                });
            }

            const hasVerified = member.roles.cache.has(verifiedRole.id);
            const hasUnverified = unverifiedRole ? member.roles.cache.has(unverifiedRole.id) : false;

            if (hasVerified && !hasUnverified) {
                const modeNote = gConfig.verifyDailyMode ? '\nℹ️ Xác thực của bạn được giữ cho đến khi quản trị viên đặt lại.' : '';
                return interaction.reply({ content: `✅ Bạn đã xác thực trước đó rồi!${modeNote}`, flags: MessageFlags.Ephemeral });
            }

            try {
                await member.roles.add(verifiedRole.id);
                if (unverifiedRole && member.roles.cache.has(unverifiedRole.id)) {
                    await member.roles.remove(unverifiedRole.id);
                }
            } catch (err) {
                console.error(`❌ [Verify Role Error] Guild: ${guild.id}, User: ${member.id}`, err);
                return interaction.reply({ 
                    content: '❌ Mimi không thể gán vai trò xác thực do lỗi hệ thống Discord.\n\nMã lỗi: `MIMI-VERIFY-ROLE-002`', flags: MessageFlags.Ephemeral 
                });
            }

            if (gConfig.verifyDailyMode) {
                if (!gConfig.verifyDailyMembers) gConfig.verifyDailyMembers = {};
                gConfig.verifyDailyMembers[member.id] = true;
                saveConfig();
            }

            const modeMsg = gConfig.verifyDailyMode
                ? '🎉 **Xác thực thành công!** Chào mừng bạn đến với server.\nℹ️ Xác thực của bạn được giữ cho đến khi quản trị viên đặt lại.'
                : '🎉 **Xác thực thành công!** Chào mừng bạn đến với server, giờ bạn đã có thể xem toàn bộ kênh.';

            return interaction.reply({ content: modeMsg, flags: MessageFlags.Ephemeral });
        }

        if (customId === 'check_in_btn' || customId === 'check_out_btn') {
            if (gConfig.attendanceEnabled === false) {
                return interaction.reply({ content: 'ℹ️ Hệ thống chấm công hiện đang được quản trị viên **TẮT**.', flags: MessageFlags.Ephemeral });
            }
            if (!gConfig.attendance) gConfig.attendance = {};
            if (!gConfig.history) gConfig.history = {};

            const logChannel = gConfig.logChannelId ? guild.channels.cache.get(gConfig.logChannelId) : null;
            
            const now = nowVN();
            const dateString = `${String(now.getUTCDate()).padStart(2,'0')}/${String(now.getUTCMonth()+1).padStart(2,'0')}/${now.getUTCFullYear()}`;

            if (customId === 'check_in_btn') {
                if (gConfig.attendance[user.id]) {
                    await interaction.reply({ content: '⚠️ Bạn đã check-in trước đó rồi và chưa kết thúc ca làm cũ!', flags: MessageFlags.Ephemeral });
                    setTimeout(() => interaction.deleteReply().catch(() => null), 5000);
                    return;
                }
                const historyRecords = gConfig.history[user.id]?.records || [];
                if (historyRecords.length > 0) {
                    const lastRecord = historyRecords[historyRecords.length - 1];
                    const lastCheckIn = new Date(lastRecord.checkIn).getTime();
                    const diff = Date.now() - lastCheckIn;
                    const cooldownMs = 0; // Removed 4-hour cooldown
                    if (diff < cooldownMs) {
                        const remain = cooldownMs - diff;
                        const h = Math.floor(remain / 3600000);
                        const m = Math.floor((remain % 3600000) / 60000);
                        await interaction.reply({ content: `⚠️ Bạn chỉ có thể check-in lại sau **${h} giờ ${m} phút** kể từ lần check-in trước!`, flags: MessageFlags.Ephemeral });
                        setTimeout(() => interaction.deleteReply().catch(() => null), 5000);
                        return;
                    }
                }
                gConfig.attendance[user.id] = new Date().toISOString(); saveConfig();
                
                await interaction.reply({ content: `🟢 **Check-In Thành Công!** Lúc: \`${formatTimeVN(Date.now()).split(' ')[0]} ${dateString}\``, flags: MessageFlags.Ephemeral });
                setTimeout(() => interaction.deleteReply().catch(() => null), 5000);
                
                if (logChannel) {
                    const container = new ContainerBuilder()
                        .setAccentColor(0x2ECC71)
                        .addTextDisplayComponents(new TextDisplayBuilder().setContent('## 📥 THÔNG BÁO VÀO CA (CHECK-IN)'))
                        .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Medium).setDivider(true))
                        .addSectionComponents(
                            new SectionBuilder()
                                .addTextDisplayComponents(
                                    new TextDisplayBuilder().setContent(
                                        `> Nhân sự ${user} vừa kích hoạt chấm công trực tuyến.\n\n` +
                                        `**📅 Ngày Làm Việc:** \`${dateString}\`\n` +
                                        `**⏰ Giờ Vào Ca:** \`${formatTimeVN(Date.now()).split(' ')[0]}\``
                                    )
                                )
                                .setThumbnailAccessory(new ThumbnailBuilder().setURL(user.displayAvatarURL({ dynamic: true })))
                        );
                    logChannel.send({ components: [container], flags: MessageFlags.IsComponentsV2 }).catch(() => null);
                }
                return;
            }

            if (customId === 'check_out_btn') {
                if (!gConfig.attendance[user.id]) {
                    await interaction.reply({ content: '❌ Bạn chưa bấm Check-In đầu ca!', flags: MessageFlags.Ephemeral });
                    setTimeout(() => interaction.deleteReply().catch(() => null), 5000);
                    return;
                }
                
                const checkInTime = new Date(gConfig.attendance[user.id]);
                const nowReal = new Date();
                const diffMs = nowReal - checkInTime;
                const diffHours = diffMs / (1000 * 60 * 60);

                delete gConfig.attendance[user.id];
                if (!gConfig.history[user.id]) gConfig.history[user.id] = { username: user.username, records: [] };
                gConfig.history[user.id].records.push({ checkIn: checkInTime.toISOString(), checkOut: nowReal.toISOString(), hours: diffHours });
                saveConfig();

                const totalSeconds = Math.floor(diffMs / 1000);
                const displayHours = Math.floor(totalSeconds / 3600);
                const displayMinutes = Math.floor((totalSeconds % 3600) / 60);
                const displaySeconds = totalSeconds % 60;

                await interaction.reply({ 
                    content: `🔴 **Check-Out Thành Công!**\n• Thời gian làm việc: \`${displayHours} giờ ${displayMinutes} phút ${displaySeconds} giây\`.`, flags: MessageFlags.Ephemeral 
                });
                setTimeout(() => interaction.deleteReply().catch(() => null), 5000);
                
                if (logChannel) {
                    const container = new ContainerBuilder()
                        .setAccentColor(0xE74C3C)
                        .addTextDisplayComponents(new TextDisplayBuilder().setContent('## 📤 THÔNG BÁO RA CA (CHECK-OUT)'))
                        .addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Medium).setDivider(true))
                        .addSectionComponents(
                            new SectionBuilder()
                                .addTextDisplayComponents(
                                    new TextDisplayBuilder().setContent(
                                        `> Nhân sự ${user} đã hoàn thành ca làm việc.\n\n` +
                                        `**📅 Ngày Làm Việc:** \`${dateString}\`\n` +
                                        `**⏰ Giờ Vào Ca:** \`${formatTimeVN(checkInTime).split(' ')[0]}\`\n` +
                                        `**⏰ Giờ Rời Ca:** \`${formatTimeVN(Date.now()).split(' ')[0]}\`\n` +
                                        `**⏱️ Tổng Thời Gian Làm:** \`${displayHours} giờ ${displayMinutes} phút ${displaySeconds} giây\``
                                    )
                                )
                                .setThumbnailAccessory(new ThumbnailBuilder().setURL(user.displayAvatarURL({ dynamic: true })))
                        );
                    logChannel.send({ components: [container], flags: MessageFlags.IsComponentsV2 }).catch(() => null);
                }
                return;
            }
        }

        if (customId.startsWith('create_ticket_btn')) {
            if (!gConfig.isTicketSetup) {
                await interaction.reply({ content: '⚠️ Hệ thống Ticket chưa được bật, vui lòng liên hệ admin.', flags: MessageFlags.Ephemeral });
                return;
            }
            const buttonLabel = customId.includes(':') ? customId.split(':')[1] : 'Ticket';
            const modal = new ModalBuilder().setCustomId(`ticket_modal:${buttonLabel}`).setTitle(`Form Gửi Nội Dung Hỗ Trợ`);
            const contentInput = new TextInputBuilder()
                .setCustomId('ticket_reason_input').setLabel('Nội dung cần hỗ trợ ngắn gọn là gì?').setStyle(TextInputStyle.Paragraph)
                .setPlaceholder('Ví dụ: Cần hỗ trợ xác thực thành viên').setRequired(true).setMaxLength(50);

            modal.addComponents(new ActionRowBuilder().addComponents(contentInput));
            return interaction.showModal(modal);
        }

        try {
            if (['accept_ticket_btn', 'reject_ticket_btn', 'close_ticket_btn'].includes(customId)) {
                const savedState = getTicketState(channel.id);
                const originEmbed = readMessageEmbed(interaction.message);
                const state = savedState || ticketStateFromPanel(interaction.message, { botId: client.user.id, channelCreatedAtMs: channel.createdTimestamp });
                if (!state || (state.panelMessageId && state.panelMessageId !== interaction.message.id)) {
                    return interaction.reply({ content: 'Không xác định được ticket từ bảng này. Mimi giữ nguyên phòng; hãy liên hệ quản trị viên.', flags: MessageFlags.Ephemeral });
                }
                if (ticketCloseJobs.has(channel.id)) return interaction.reply({ content: 'Mimi đang lưu transcript và đóng ticket này.', flags: MessageFlags.Ephemeral });
                const creatorId = state.creatorId;
                if (customId === 'accept_ticket_btn') {
                    if (!member.permissions.has(PermissionFlagsBits.ManageChannels)) {
                        return interaction.reply({ content: 'Bạn không có quyền tiếp nhận ticket này.', flags: MessageFlags.Ephemeral });
                    }
                    if (state.status === 'claimed') return interaction.reply({ content: 'Ticket này đã được tiếp nhận.', flags: MessageFlags.Ephemeral });
                    const claimed = saveTicketState(channel.id, guild.id, { ...state, status: 'claimed', staffId: user.id, expiresAtMs: null });
                    scheduleTicketClose(channel, guild, gConfig, claimed); // Huỷ hạn đóng trước mọi lượt chờ Discord.
                    await interaction.deferUpdate();
                    const updatedEmbed = new EmbedBuilder(originEmbed || {})
                        .setColor('#2ECC71')
                        .setDescription((originEmbed?.description || '').split('\n\n• **Phân loại:**')[0] + '\n\n• **Phân loại:** Ticket\n• **Trạng thái:** ĐÃ TIẾP NHẬN\n• **Nhân sự hỗ trợ:** <@' + user.id + '>')
                        .setFooter({ text: 'ID Người tạo: ' + creatorId + ' | Thợ xử lý: ' + user.id });
                    const row = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId('reject_ticket_btn').setLabel('Hủy nhận').setStyle(ButtonStyle.Secondary),
                        new ButtonBuilder().setCustomId('close_ticket_btn').setLabel('Đóng ticket').setStyle(ButtonStyle.Danger)
                    );
                    await interaction.editReply({ embeds: [updatedEmbed], components: [row] });
                    return channel.send({ content: '<@' + creatorId + '>, quản trị viên <@' + user.id + '> đã nhận hỗ trợ bạn.', allowedMentions: { parse: [], users: [creatorId] } });
                }
                if (customId === 'reject_ticket_btn') {
                    if (state.status !== 'claimed' || user.id !== state.staffId) {
                        return interaction.reply({ content: 'Bạn không phải người đã nhận ca này.', flags: MessageFlags.Ephemeral });
                    }
                    const expiresAtMs = Date.now() + 12 * 60 * 60 * 1000;
                    const waiting = saveTicketState(channel.id, guild.id, { ...state, status: 'cooldown', staffId: null, expiresAtMs });
                    scheduleTicketClose(channel, guild, gConfig, waiting);
                    await interaction.deferUpdate();
                    const embed = new EmbedBuilder().setColor('#F1C40F').setTitle(originEmbed?.title || 'Ticket hỗ trợ')
                        .setDescription((gConfig.ticketWelcomeMessage || 'Vui lòng ghi rõ nội dung cần hỗ trợ.').replace(/\\n/g, '\n') + '\n\nCa hỗ trợ vừa bị hủy nhận.\n• **Trạng thái:** Đang chờ người khác tiếp nhận\n• **Tự động xóa phòng vào lúc:** ' + formatTimeVN(expiresAtMs))
                        .addFields({ name: 'Chi tiết yêu cầu mở phòng:', value: originEmbed?.fields?.find(f => f.name.includes('Chi tiết yêu cầu'))?.value || 'Không rõ' })
                        .setFooter({ text: 'ID Người tạo: ' + creatorId });
                    const row = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId('accept_ticket_btn').setLabel('Chấp nhận').setStyle(ButtonStyle.Success),
                        new ButtonBuilder().setCustomId('close_ticket_btn').setLabel('Đóng ticket').setStyle(ButtonStyle.Danger)
                    );
                    await interaction.editReply({ embeds: [embed], components: [row] });
                    const staffMention = getAdminRoleMention(guild);
                    const staffRoles = [...staffMention.matchAll(/<@&(\d+)>/g)].map(match => match[1]);
                    const staffUsers = [...staffMention.matchAll(/<@(\d+)>/g)].map(match => match[1]);
                    return channel.send({ content: `🔔 **Ticket cần BQT tiếp nhận lại**\n${staffMention}, ca hỗ trợ đã được hủy nhận. Vui lòng **Chấp nhận** để tiếp tục hỗ trợ <@${creatorId}>.\nTicket chờ đến <t:${Math.floor(expiresAtMs / 1000)}:R>.`,
                        allowedMentions: { parse: [], roles: staffRoles, users: staffUsers } });
                }
                if (user.id !== creatorId && !member.permissions.has(PermissionFlagsBits.ManageChannels)) {
                    return interaction.reply({ content: 'Bạn không có quyền đóng ticket này.', flags: MessageFlags.Ephemeral });
                }
                await interaction.deferReply({ flags: MessageFlags.Ephemeral });
                const result = await closeAndArchiveTicket(channel, guild, user, gConfig, creatorId);
                return interaction.editReply({ content: result.closed
                    ? 'Đã lưu transcript về kênh lưu trữ và đóng ticket.' + (result.dmDelivered ? ' Bản sao đã được gửi qua DM cho người mở.' : ' Không gửi được DM; bản sao vẫn ở kênh lưu trữ.')
                    : result.failedStage === 'delete' ? 'Transcript đã được lưu và gửi, nhưng Mimi giữ nguyên phòng vì chưa xoá được kênh. Hãy kiểm tra quyền Quản lý kênh.'
                    : result.failedStage === 'history-check'
                        ? (typeof result.error === 'string' && result.error.startsWith('Có tin nhắn mới')
                            ? 'Có tin nhắn mới trong lúc lưu transcript. Mimi giữ nguyên ticket; hãy đóng lại để lưu cả nội dung mới.'
                            : 'Transcript hiện tại đã được lưu, nhưng chưa kiểm tra được tin nhắn mới nên Mimi giữ nguyên ticket. Hãy thử đóng lại.')
                    : 'Mimi giữ nguyên ticket vì chưa thể hoàn tất lưu/gửi transcript. Hãy kiểm tra quyền đọc lịch sử, gửi tệp và kênh lưu trữ.' }).catch(() => null);
            }

            // ==========================================
            // 🔊 NÚT MỞ BẢNG QUẢN LÝ PHÒNG VOICE RIÊNG
            // ==========================================
            if (customId === 'voiceroom_settings_btn') {
                const voiceChannel = member.voice?.channel;
                if (!gConfig.voiceRooms) gConfig.voiceRooms = {};

                if (!voiceChannel || !(voiceChannel.id in gConfig.voiceRooms)) {
                    return interaction.reply({ content: '❌ Bạn cần đang ở trong **phòng Voice riêng** của mình để dùng chức năng này.', flags: MessageFlags.Ephemeral });
                }

                const ownerId = gConfig.voiceRooms[voiceChannel.id];
                if (ownerId !== user.id && !member.permissions.has(PermissionFlagsBits.ManageChannels)) {
                    return interaction.reply({ content: '❌ Chỉ **chủ phòng** mới có quyền quản lý phòng này.', flags: MessageFlags.Ephemeral });
                }

                const everyoneOverwrite = voiceChannel.permissionOverwrites.cache.get(guild.id);
                const isLocked = everyoneOverwrite?.deny.has(PermissionFlagsBits.Connect) || false;
                const isHidden = everyoneOverwrite?.deny.has(PermissionFlagsBits.ViewChannel) || false;

                const vrRow1 = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(`vr_lock:${voiceChannel.id}`).setLabel(isLocked ? '🔓 Mở Phòng' : '🔒 Khóa Phòng').setStyle(isLocked ? ButtonStyle.Success : ButtonStyle.Danger),
                    new ButtonBuilder().setCustomId(`vr_hide:${voiceChannel.id}`).setLabel(isHidden ? '👁️ Hiện Phòng' : '🙈 Ẩn Phòng').setStyle(isHidden ? ButtonStyle.Success : ButtonStyle.Secondary),
                    new ButtonBuilder().setCustomId(`vr_rename:${voiceChannel.id}`).setLabel('✏️ Đổi Tên').setStyle(ButtonStyle.Primary),
                    new ButtonBuilder().setCustomId(`vr_limit:${voiceChannel.id}`).setLabel('🔢 Giới Hạn').setStyle(ButtonStyle.Primary)
                );
                const vrRow2 = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(`vr_kick:${voiceChannel.id}`).setLabel('👢 Kick Thành Viên').setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder().setCustomId(`vr_transfer:${voiceChannel.id}`).setLabel('👑 Chuyển Chủ Phòng').setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder().setCustomId(`vr_delete:${voiceChannel.id}`).setLabel('🗑️ Xóa Phòng').setStyle(ButtonStyle.Danger),
                    new ButtonBuilder().setLabel('🌐 Máy Chủ Hỗ Trợ').setStyle(ButtonStyle.Link).setURL(SUPPORT_LINK)
                );

                const settingsContainer = new ContainerBuilder()
                    .setAccentColor(0x5865F2)
                    .addTextDisplayComponents(
                        new TextDisplayBuilder().setContent(`## ⚙️ Quản Lý Phòng: ${voiceChannel.name}`)
                    )
                    .addSeparatorComponents(
                        new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true)
                    )
                    .addTextDisplayComponents(
                        new TextDisplayBuilder().setContent(
                            `👑 Chủ phòng: <@${ownerId}>\n` +
                            `👥 Giới hạn hiện tại: **${voiceChannel.userLimit === 0 ? 'Không giới hạn' : voiceChannel.userLimit}**\n` +
                            `🔒 Trạng thái khóa: **${isLocked ? 'Đã khóa' : 'Đang mở'}**\n` +
                            `🙈 Trạng thái ẩn: **${isHidden ? 'Đã ẩn' : 'Đang hiện'}**`
                        )
                    )
                    .addSeparatorComponents(
                        new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true)
                    )
                    .addActionRowComponents(vrRow1)
                    .addActionRowComponents(vrRow2);

                return interaction.reply({ components: [settingsContainer], flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral });
            }

            // ==========================================
            // 🔊 CÁC NÚT THAO TÁC TRÊN PHÒNG VOICE RIÊNG (vr_*)
            // ==========================================
            if (customId.startsWith('vr_') && customId.includes(':')) {
                const [vrAction, targetChanId] = customId.split(':');
                if (!gConfig.voiceRooms) gConfig.voiceRooms = {};

                const voiceChannel = guild.channels.cache.get(targetChanId);
                if (!voiceChannel || !(targetChanId in gConfig.voiceRooms)) {
                    return interaction.reply({ content: '❌ Phòng này không còn tồn tại.', flags: MessageFlags.Ephemeral });
                }

                const ownerId = gConfig.voiceRooms[targetChanId];
                if (ownerId !== user.id && !member.permissions.has(PermissionFlagsBits.ManageChannels)) {
                    return interaction.reply({ content: '❌ Chỉ **chủ phòng** mới có quyền quản lý phòng này.', flags: MessageFlags.Ephemeral });
                }

                if (vrAction === 'vr_lock') {
                    const everyoneOverwrite = voiceChannel.permissionOverwrites.cache.get(guild.id);
                    const isLocked = everyoneOverwrite?.deny.has(PermissionFlagsBits.Connect) || false;
                    await voiceChannel.permissionOverwrites.edit(guild.id, { Connect: isLocked ? null : false }).catch(() => null);
                    return interaction.reply({ content: isLocked ? '🔓 Đã **mở** phòng, mọi người có thể vào lại.' : '🔒 Đã **khóa** phòng, không ai vào thêm được nữa.', flags: MessageFlags.Ephemeral });
                }

                if (vrAction === 'vr_hide') {
                    const everyoneOverwrite = voiceChannel.permissionOverwrites.cache.get(guild.id);
                    const isHidden = everyoneOverwrite?.deny.has(PermissionFlagsBits.ViewChannel) || false;
                    await voiceChannel.permissionOverwrites.edit(guild.id, { ViewChannel: isHidden ? null : false }).catch(() => null);
                    return interaction.reply({ content: isHidden ? '👁️ Đã **hiện** phòng trở lại trong danh sách kênh.' : '🙈 Đã **ẩn** phòng khỏi danh sách kênh.', flags: MessageFlags.Ephemeral });
                }

                if (vrAction === 'vr_delete') {
                    await interaction.reply({ content: '🗑️ Đang xóa phòng...', flags: MessageFlags.Ephemeral });
                    delete gConfig.voiceRooms[targetChanId];
                    saveConfig();
                    await voiceChannel.delete().catch(() => null);
                    return;
                }

                if (vrAction === 'vr_rename') {
                    const modal = new ModalBuilder().setCustomId(`vr_rename_modal:${voiceChannel.id}`).setTitle('Đổi Tên Phòng Voice');
                    const nameInput = new TextInputBuilder()
                        .setCustomId('vr_new_name').setLabel('Tên phòng mới').setStyle(TextInputStyle.Short)
                        .setValue(voiceChannel.name).setMaxLength(90).setRequired(true);
                    modal.addComponents(new ActionRowBuilder().addComponents(nameInput));
                    return interaction.showModal(modal);
                }

                if (vrAction === 'vr_limit') {
                    const modal = new ModalBuilder().setCustomId(`vr_limit_modal:${voiceChannel.id}`).setTitle('Giới Hạn Thành Viên Phòng');
                    const limitInput = new TextInputBuilder()
                        .setCustomId('vr_new_limit').setLabel('Số người tối đa (0 = không giới hạn)')
                        .setStyle(TextInputStyle.Short).setPlaceholder('Nhập 0 đến 99').setValue(String(voiceChannel.userLimit || 0)).setMaxLength(2).setRequired(true);
                    modal.addComponents(new ActionRowBuilder().addComponents(limitInput));
                    return interaction.showModal(modal);
                }

                if (vrAction === 'vr_kick' || vrAction === 'vr_transfer') {
                    const humanMembers = voiceChannel.members.filter(m => !m.user.bot && m.id !== ownerId);
                    if (humanMembers.size === 0) {
                        return interaction.reply({ content: '❌ Không có thành viên nào khác trong phòng để chọn.', flags: MessageFlags.Ephemeral });
                    }

                    const selectMenu = new StringSelectMenuBuilder()
                        .setCustomId(`${vrAction}_select:${voiceChannel.id}`)
                        .setPlaceholder(vrAction === 'vr_kick' ? '👢 Chọn thành viên cần kick...' : '👑 Chọn người nhận quyền chủ phòng...')
                        .addOptions(humanMembers.map(m => new StringSelectMenuOptionBuilder().setLabel(m.displayName).setValue(m.id)).slice(0, 25));

                    return interaction.reply({ components: [new ActionRowBuilder().addComponents(selectMenu)], flags: MessageFlags.Ephemeral });
                }
            }
        } catch (err) { console.error(err); }
    }

    // ==========================================
    // KHỐI 3: XỬ LÝ KHI USER SUBMIT FORM MODAL
    // ==========================================
    // 🎉 Xử lý nút Tham Gia Sự Kiện Liên Server
    if (interaction.isButton() && interaction.customId === 'sys_event_join') {
        if (!activeSystemEvent) {
            return interaction.reply({ content: '❌ Sự kiện này đã kết thúc rồi!', flags: 64 }).catch(() => null);
        }
        const uid = interaction.user.id;
        if (activeSystemEvent.participants.has(uid)) {
            return interaction.reply({ content: '⚠️ Bạn đã tham gia sự kiện này rồi!', flags: 64 }).catch(() => null);
        }
        activeSystemEvent.participants.add(uid);
        
        const count = activeSystemEvent.participants.size;
        // Phản hồi người dùng ngay lập tức để tránh lỗi timeout 10062
        await interaction.reply({ content: `✅ Bạn đã tham gia sự kiện thành công! (Tổng: ${count} người)`, flags: 64 }).catch(() => null);

        // Cập nhật embed hiển thị số người tham gia ở TẤT CẢ server (chạy ngầm)
        (async () => {
            for (const m of activeSystemEvent.messages) {
                try {
                    const g = client.guilds.cache.get(m.guildId);
                    if (!g) continue;
                    const ch = g.channels.cache.get(m.channelId);
                    if (!ch) continue;
                    const msg = await ch.messages.fetch(m.messageId).catch(() => null);
                    const previous = msg ? readMessageEmbed(msg) : null;
                    if (!previous) continue;
                    const oldEmbed = EmbedBuilder.from(previous);
                    const fieldIdx = oldEmbed.data.fields.findIndex(f => f.name.includes('Số người tham gia'));
                    if (fieldIdx !== -1) {
                        oldEmbed.data.fields[fieldIdx].value = `**${count}** người`;
                        await msg.edit({ embeds: [oldEmbed] }).catch(() => null);
                    }
                } catch (e) { /* ignore */ }
            }
        })();
        return;
    }

        // 🐾 Xử lý Modal Đổi Tên Thú Cưng
    if (interaction.isModalSubmit() && interaction.customId.startsWith('pet_modal_rename:')) {
        const ownerId = interaction.customId.split(':')[1];
        if (interaction.user.id !== ownerId) {
            return interaction.reply({ content: '❌ Bạn không có quyền đổi tên thú cưng này!', flags: MessageFlags.Ephemeral });
        }
        const userData = getUserData(interaction.user.id);
        if (!userData.pet) return interaction.reply({ content: '❌ Bạn chưa có thú cưng!', flags: MessageFlags.Ephemeral });

        const newName = interaction.fields.getTextInputValue('pet_name_input')?.trim();
        if (!newName || newName.length > 20) return interaction.reply({ content: '❌ Tên phải có từ 1 đến 20 ký tự!', flags: MessageFlags.Ephemeral });

        applyPetDecayRealtime(userData.pet);
        userData.pet.name = newName;
        saveEconomy();

        const notice = `✏️ **${interaction.user.username}** đã đổi tên thú cưng thành **${newName}**!`;
        try {
            await petPanels.update(interaction, notice);
        } catch {
            const respond = interaction.deferred ? 'followUp' : 'reply';
            return interaction[respond]({ content: `✅ Đã đổi tên thú cưng thành **${newName}**!`, flags: MessageFlags.Ephemeral });
        }
        return;
    }

    if (interaction.isModalSubmit() && interaction.customId === 'afk_modal') {
        const reason = interaction.fields.getTextInputValue('afk_reason') || 'Không có lý do';
        const userData = getUserData(interaction.user.id);
        userData.afk = {
            reason: reason,
            timestamp: Date.now()
        };
        saveEconomy();
        return interaction.reply({ content: `✅ Bạn đã bật chế độ treo máy (AFK).\n📝 **Lý do:** ${reason}\n*(Bot sẽ tự động thông báo khi có ai tag bạn. Nhắn 1 tin bất kỳ để tắt AFK)*` });
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('ticket_modal:')) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        if (!gConfig.isTicketSetup) return interaction.editReply({ content: 'Hệ thống ticket chưa được bật. Hãy liên hệ quản trị viên.' });
        const buttonText = interaction.customId.split(':')[1] || 'Ticket';
        const userReason = interaction.fields.getTextInputValue('ticket_reason_input');
        
        const cleanReasonPrefix = removeAccentsAndSpaces(userReason);
        const cleanUsername = removeAccentsAndSpaces(user.username);
        const channelName = `🎫-${cleanReasonPrefix}-${cleanUsername}`;

        // Giới hạn 1 người chỉ được tạo 1 ticket (kiểm tra phần đuôi tên kênh chứa tên user)
        const existingChannel = guild.channels.cache.find(ch => getTicketState(ch.id)?.creatorId === user.id ||
            (ch.parentId === gConfig.ticketCategoryId && ch.name.endsWith(`-${cleanUsername}`)));
        if (existingChannel) {
            await interaction.editReply({ content: `⚠️ Bạn đang có một kênh hỗ trợ đang mở: ${existingChannel}. Vui lòng đóng kênh đó trước khi tạo yêu cầu mới!` });
            return;
        }

        const baseOverwrites = [
            { id: guild.id, deny: [PermissionFlagsBits.ViewChannel] }, 
            { id: user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.AttachFiles, PermissionFlagsBits.ReadMessageHistory] },
            { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles, PermissionFlagsBits.EmbedLinks] }
        ];
        guild.roles.cache.forEach(role => {
            if (role.id !== guild.id && role.permissions.has(PermissionFlagsBits.ManageChannels)) {
                baseOverwrites.push({ id: role.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] });
            }
        });

        const ticketChannel = await guild.channels.create({
            name: channelName, type: ChannelType.GuildText, parent: (guild.channels.cache.get(gConfig.ticketCategoryId) ? gConfig.ticketCategoryId : null), permissionOverwrites: baseOverwrites
        });

        const waitTime = 24 * 60 * 60 * 1000;
        const openedAtMs = Date.now();
        const targetExpireTime = new Date(openedAtMs + waitTime);
        const initialTicketState = saveTicketState(ticketChannel.id, guild.id, {
            creatorId: user.id, status: 'pending', staffId: null,
            openedAtMs, expiresAtMs: targetExpireTime.getTime(), panelMessageId: null
        });
        const expireTimestamp = Math.floor(targetExpireTime.getTime() / 1000);
        const expireTimeString = formatTimeVN(targetExpireTime);

        const customWelcomeText = gConfig.ticketWelcomeMessage ? gConfig.ticketWelcomeMessage.replace(/\\n/g, '\n') : "Vui lòng ghi rõ nội dung cần hỗ trợ.";
        const insideEmbed = new EmbedBuilder()
            .setColor('#ED4245')
            .setTitle(`🎫 Kênh Ticket - ${user.username}`)
            .setDescription(`${customWelcomeText}\n\n• **Phân loại:** \`${buttonText}\`\n• **Người tạo:** ${user}\n• **Trạng thái:** ⏳ Đang chờ hỗ trợ\n• **Tự động xóa phòng vào lúc:** \`${expireTimeString}\``)
            .addFields({ name: '📝 Chi tiết yêu cầu mở phòng:', value: `\`\`\`${userReason}\`\`\`` })
            .setFooter({ text: `ID Người tạo: ${user.id}` });

        const ticketRow = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('accept_ticket_btn').setLabel('✅ Chấp Nhận').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId('close_ticket_btn').setLabel('🔒 Đóng Ticket').setStyle(ButtonStyle.Danger)
        );

        const staffMention = getAdminRoleMention(guild);
        const staffRoles = [...staffMention.matchAll(/<@&(\d+)>/g)].map(match => match[1]);
        const staffUsers = [...staffMention.matchAll(/<@(\d+)>/g)].map(match => match[1]);
        const ticketPanel = await ticketChannel.send({
            content: `🔔 **Yêu cầu mới — chờ BQT xác nhận**\n${staffMention}, vui lòng **Chấp nhận** để tiếp nhận đơn của ${user}.`,
            embeds: [insideEmbed], components: [ticketRow],
            allowedMentions: { parse: [], roles: staffRoles, users: staffUsers, repliedUser: false }
        });
        const ticketState = saveTicketState(ticketChannel.id, guild.id, { ...(getTicketState(ticketChannel.id) || initialTicketState), panelMessageId: ticketPanel.id });
        if (!ticketCloseJobs.has(ticketChannel.id)) scheduleTicketClose(ticketChannel, guild, gConfig, ticketState);
        if (ticketState.status !== 'claimed') await ticketChannel.send({ content: `⚠️ **THÔNG BÁO CHỜ DUYỆT:** Tự động xóa sau **<t:${expireTimestamp}:R>** nếu không có admin nhận.` }).catch(() => null);
        
        await interaction.editReply({ content: `🎉 Đã tạo phòng hỗ trợ thành công: ${ticketChannel}` });
        setTimeout(() => interaction.deleteReply().catch(() => null), 5000);
        return;
    }

    // ==========================================
    // 🔊 XỬ LÝ MODAL ĐỔI TÊN / GIỚI HẠN PHÒNG VOICE RIÊNG
    // ==========================================
    if (interaction.isModalSubmit() && (interaction.customId.startsWith('vr_rename_modal:') || interaction.customId.startsWith('vr_limit_modal:'))) {
        const [modalType, targetChanId] = interaction.customId.split(':');
        if (!gConfig.voiceRooms) gConfig.voiceRooms = {};

        const voiceChannel = guild.channels.cache.get(targetChanId);
        if (!voiceChannel || !(targetChanId in gConfig.voiceRooms)) {
            return interaction.reply({ content: '❌ Phòng này không còn tồn tại.', flags: MessageFlags.Ephemeral });
        }

        const ownerId = gConfig.voiceRooms[targetChanId];
        if (ownerId !== user.id && !member.permissions.has(PermissionFlagsBits.ManageChannels)) {
            return interaction.reply({ content: '❌ Bạn không còn là chủ phòng này.', flags: MessageFlags.Ephemeral });
        }

        if (modalType === 'vr_rename_modal') {
            const newName = interaction.fields.getTextInputValue('vr_new_name').trim().slice(0, 100);
            if (!newName) return interaction.reply({ content: '❌ Tên phòng không được để trống.', flags: MessageFlags.Ephemeral });
            try {
                await voiceChannel.setName(newName);
                return interaction.reply({ content: `✏️ Đã đổi tên phòng thành **${newName}**.`, flags: MessageFlags.Ephemeral });
            } catch (err) {
                console.error("❌ Lỗi đổi tên kênh voice:", err);
                return interaction.reply({ content: '❌ Không thể đổi tên phòng. Có thể bạn đã chạm giới hạn tần suất của Discord (tối đa 2 lần đổi tên trong 10 phút). Vui lòng thử lại sau!', flags: MessageFlags.Ephemeral }).catch(() => null);
            }
        }

        if (modalType === 'vr_limit_modal') {
            const raw = interaction.fields.getTextInputValue('vr_new_limit').trim();
            const limit = parseInt(raw, 10);
            if (isNaN(limit) || limit < 0 || limit > 99) {
                return interaction.reply({ content: '❌ Vui lòng nhập số từ 0 đến 99 (0 = không giới hạn).', flags: MessageFlags.Ephemeral });
            }
            try {
                await voiceChannel.setUserLimit(limit);
                return interaction.reply({ content: `🔢 Đã đặt giới hạn thành viên: **${limit === 0 ? 'Không giới hạn' : limit}**.`, flags: MessageFlags.Ephemeral });
            } catch (err) {
                console.error("❌ Lỗi đặt giới hạn kênh voice:", err);
                return interaction.reply({ content: '❌ Không thể đặt giới hạn phòng. Có thể bạn đã chạm giới hạn tần suất của Discord (tối đa 2 lần thay đổi trong 10 phút). Vui lòng thử lại sau!', flags: MessageFlags.Ephemeral }).catch(() => null);
            }
        }
    }

    // ==========================================
    // 🔊 XỬ LÝ CHỌN THÀNH VIÊN ĐỂ KICK / CHUYỂN CHỦ PHÒNG VOICE RIÊNG
    // ==========================================
    if (interaction.isStringSelectMenu() && (interaction.customId.startsWith('vr_kick_select:') || interaction.customId.startsWith('vr_transfer_select:'))) {
        const [selectAction, targetChanId] = interaction.customId.split(':');
        if (!gConfig.voiceRooms) gConfig.voiceRooms = {};

        const voiceChannel = guild.channels.cache.get(targetChanId);
        if (!voiceChannel || !(targetChanId in gConfig.voiceRooms)) {
            return interaction.update({ content: '❌ Phòng này không còn tồn tại.', components: [] });
        }

        const ownerId = gConfig.voiceRooms[targetChanId];
        if (ownerId !== user.id && !member.permissions.has(PermissionFlagsBits.ManageChannels)) {
            return interaction.update({ content: '❌ Bạn không còn là chủ phòng này.', components: [] });
        }

        const targetId = interaction.values[0];
        const targetMember = guild.members.cache.get(targetId);

        if (selectAction === 'vr_kick_select') {
            if (targetMember?.voice.channelId === voiceChannel.id) await targetMember.voice.disconnect().catch(() => null);
            return interaction.update({ content: `👢 Đã kick <@${targetId}> khỏi phòng.`, components: [] });
        }

        if (selectAction === 'vr_transfer_select') {
            await voiceChannel.permissionOverwrites.edit(targetId, {
                ManageChannels: true, MoveMembers: true, MuteMembers: true,
                DeafenMembers: true, Connect: true, ViewChannel: true
            }).catch(() => null);
            await voiceChannel.permissionOverwrites.edit(ownerId, {
                ManageChannels: null, MoveMembers: null, MuteMembers: null, DeafenMembers: null
            }).catch(() => null);

            gConfig.voiceRooms[targetChanId] = targetId;
            saveConfig();

            return interaction.update({ content: `👑 Đã chuyển quyền chủ phòng cho <@${targetId}>.`, components: [] });
        }
    }
        if (interaction.isButton()) {
            if (interaction.customId === "bc_add_embed") {
                const draft = broadcastDrafts.get(interaction.user.id);
                if (!draft) return interaction.reply({ content: "❌ Không tìm thấy bản nháp.", flags: MessageFlags.Ephemeral });
                if (draft.embeds.length >= 4) return interaction.reply({ content: "❌ Đã đạt giới hạn tối đa 4 bảng thông báo!", flags: MessageFlags.Ephemeral });
                const modal = new ModalBuilder().setCustomId("bc_modal_add").setTitle("Thêm Mục Thông Báo");
                const titleInput = new TextInputBuilder().setCustomId("title").setLabel("Tiêu đề (tuỳ chọn)").setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(256);
                const descInput = new TextInputBuilder().setCustomId("desc").setLabel("Nội dung thông báo").setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(3500);
                const imageInput = new TextInputBuilder().setCustomId("image").setLabel("Link ảnh / Banner URL (tuỳ chọn)").setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(500);
                const footerInput = new TextInputBuilder().setCustomId("footer").setLabel("Chân trang / Footer (tuỳ chọn)").setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(256);
                modal.addComponents(
                    new ActionRowBuilder().addComponents(titleInput),
                    new ActionRowBuilder().addComponents(descInput),
                    new ActionRowBuilder().addComponents(imageInput),
                    new ActionRowBuilder().addComponents(footerInput)
                );
                return interaction.showModal(modal);
            }
            if (interaction.customId === "bc_color_menu") {
                const draft = broadcastDrafts.get(interaction.user.id);
                if (!draft || draft.embeds.length === 0) return interaction.reply({ content: "❌ Chưa có bảng nào để đổi màu!", flags: MessageFlags.Ephemeral });
                const modal = new ModalBuilder().setCustomId("bc_modal_color").setTitle("Đổi Màu Bảng Cuối");
                const colorInput = new TextInputBuilder().setCustomId("color").setLabel("Mã màu HEX (VD: #FF0000 hoặc #5865F2)").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(7);
                modal.addComponents(new ActionRowBuilder().addComponents(colorInput));
                return interaction.showModal(modal);
            }
            if (interaction.customId === "bc_remove") {
                const draft = broadcastDrafts.get(interaction.user.id);
                if (draft && draft.embeds.length > 0) {
                    draft.embeds.pop();
                    await renderBroadcastBuilder(interaction, draft);
                }
                return;
            }
            if (interaction.customId === "bc_toggle_ping") {
                const draft = broadcastDrafts.get(interaction.user.id);
                if (draft) {
                    draft.pingEveryone = !draft.pingEveryone;
                    await renderBroadcastBuilder(interaction, draft);
                }
                return;
            }
            if (interaction.customId === "bc_send") {
                const draft = broadcastDrafts.get(interaction.user.id);
                if (!draft || draft.embeds.length === 0) return interaction.reply({ content: "❌ Chưa có bảng nào để phát sóng!", flags: MessageFlags.Ephemeral });
                if (draft.sending) return interaction.reply({ content: '⏳ Thông báo này đang được gửi. Vui lòng đợi hoàn tất.', flags: MessageFlags.Ephemeral });
                draft.sending = true;
                const guildsList = [...client.guilds.cache.values()];
                
                const loadingContainer = new ContainerBuilder().setAccentColor(0xF1C40F)
                    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`## 🚀 ĐANG PHÁT SÓNG...\n> Đang gửi thông báo tới **${guildsList.length}** máy chủ, vui lòng đợi trong giây lát!`));
                
                await interaction.update({
                    components: [loadingContainer],
                    flags: MessageFlags.IsComponentsV2
                }).catch(error => { draft.sending = false; throw error; });
                
                let sentCount = 0;
                
                const broadcastContainers = draft.embeds.map((e, idx) => {
                    const c = new ContainerBuilder().setAccentColor(parseInt(e.color.replace("#", ""), 16));
                    let text = "";
                    if (idx === 0 && draft.pingEveryone) {
                        text += "@everyone\n";
                    }
                    if (e.title) text += "## " + e.title + "\n";
                    text += e.description || "...";
                    c.addTextDisplayComponents(new TextDisplayBuilder().setContent(text));

                    if (e.image && typeof MediaGalleryBuilder !== 'undefined' && typeof MediaGalleryItemBuilder !== 'undefined') {
                        try {
                            if (e.image.startsWith('http://') || e.image.startsWith('https://')) {
                                c.addMediaGalleryComponents(
                                    new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(e.image))
                                );
                            }
                        } catch {}
                    }

                    if (e.footer) {
                        c.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true));
                        c.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${e.footer}`));
                    }
                    return c;
                });

                const v2Payload = {
                    components: broadcastContainers,
                    mimiUi: { preserve: true },
                    flags: MessageFlags.IsComponentsV2,
                    allowedMentions: { parse: draft.pingEveryone ? ["everyone"] : [] }
                };

                for (const g of guildsList) {
                    try {
                        let me = g.members.me;
                        if (!me) me = await g.members.fetchMe().catch(() => null);
                        if (!me) continue;
                        const canSend = (c) => c && me && (c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement) && c.permissionsFor(me)?.has(PermissionFlagsBits.ViewChannel) && c.permissionsFor(me)?.has(PermissionFlagsBits.SendMessages);
                        const settings = getGuildConfig(g.id);
                        const targetChannel = await notificationChannel(g, settings);
                        if (targetChannel) { await targetChannel.send(v2Payload); sentCount++; }
                    } catch (e) {}
                }
                broadcastDrafts.delete(interaction.user.id);
                
                const successContainer = new ContainerBuilder().setAccentColor(0x2ECC71)
                    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
                        `## ✅ PHÁT SÓNG THÀNH CÔNG!\n` +
                        `> Đã gửi thông báo tới **${sentCount} / ${guildsList.length}** máy chủ.`
                    ));
                
                return interaction.editReply({
                    components: [successContainer],
                    flags: MessageFlags.IsComponentsV2
                });
            }
        }
        if (interaction.isModalSubmit()) {
            if (interaction.customId === "bc_modal_add") {
                const draft = broadcastDrafts.get(interaction.user.id);
                if (draft) {
                    const title = interaction.fields.getTextInputValue("title")?.trim() || null;
                    const desc = interaction.fields.getTextInputValue("desc");
                    const image = interaction.fields.getTextInputValue("image")?.trim() || null;
                    const footer = interaction.fields.getTextInputValue("footer")?.trim() || null;
                    draft.embeds.push({ title, description: desc, image, footer, color: "#8C7CF0" });
                    await renderBroadcastBuilder(interaction, draft);
                }
                return;
            }
            if (interaction.customId === "bc_modal_color") {
                const draft = broadcastDrafts.get(interaction.user.id);
                if (draft && draft.embeds.length > 0) {
                    let color = interaction.fields.getTextInputValue("color").trim();
                    if (!color.startsWith("#")) color = "#" + color;
                    if (/^#[0-9A-Fa-f]{6}$/.test(color)) { draft.embeds[draft.embeds.length - 1].color = color; await renderBroadcastBuilder(interaction, draft); } else { return interaction.reply({ content: "❌ Mã màu không hợp lệ! Vui lòng nhập đúng định dạng HEX (VD: #FF0000 hoặc #5865F2)", flags: MessageFlags.Ephemeral }); }
                }
                return;
            }
        }
  } catch (err) {
    console.error(`❌ [interactionCreate] Lỗi khi xử lý "${interaction.commandName || interaction.customId || 'unknown'}":`, err);
    const permissionError = [50013, 50001].includes(Number(err.code));
    const errMsg = { content: permissionError
        ? 'Mimi không có đủ quyền tại máy chủ hoặc kênh này. Quản trị viên hãy kiểm tra vai trò Mimi và ghi đè quyền của kênh/danh mục. Lệnh tạo kênh cần quyền **Quản lý kênh**; gửi bảng cần **Xem kênh, Gửi tin nhắn, Nhúng liên kết**.'
        : 'Đã xảy ra lỗi khi xử lý yêu cầu này. Hãy báo quản trị viên kiểm tra console.', flags: MessageFlags.Ephemeral };
    if (interaction.isRepliable()) {
        if (interaction.deferred || interaction.replied) {
            interaction.editReply(errMsg).catch(() => null);
        } else {
            interaction.reply(errMsg).catch(() => null);
        }
    }
  }
});
// 🔑 ĐĂNG NHẬP BOT
// -----------------------------------------------------------------
if (!botToken) {
    console.error("❌ LỖI: Chưa nhập token trong config.json!");
    process.exit(1);
} else {

client.on('guildMemberAdd', async (member) => {
    updateStatsChannels(member.guild);
});
client.on('guildMemberRemove', async (member) => {
    updateStatsChannels(member.guild);
});

async function updateStatsChannels(guild) {
    try {
        if (!guild) return;
        const statsCategory = guild.channels.cache.find(c => c.type === ChannelType.GuildCategory && c.name === '📊 THỐNG KÊ MÁY CHỦ');
        if (!statsCategory) return;
        
        // Tránh fetch blocking gây GuildMembersTimeout nếu không có GuildMembers Intent hoặc lag mạng
        await guild.members.fetch({ time: 3000 }).catch(() => null);
        const totalCount = guild.memberCount || guild.members.cache.size || 0;
        const botCount = guild.members.cache.filter(m => m.user?.bot).size;
        const memberCount = Math.max(0, totalCount - botCount);
        
        const children = guild.channels.cache.filter(c => c.parentId === statsCategory.id);
        for (const [, child] of children) {
            if (child.name.startsWith('Thành Viên:')) {
                const newName = `Thành Viên: ${memberCount}`;
                if (child.name !== newName) await child.setName(newName).catch(() => null);
            } else if (child.name.startsWith('Bot:')) {
                const newName = `Bot: ${botCount}`;
                if (child.name !== newName) await child.setName(newName).catch(() => null);
            } else if (child.name.startsWith('Tổng:')) {
                const newName = `Tổng: ${totalCount}`;
                if (child.name !== newName) await child.setName(newName).catch(() => null);
            }
        }
    } catch (e) {
        // Lặng lẽ bỏ qua lỗi thống kê để không spam log console
    }
}

    client.login(botToken).catch((err) => {
        console.error("❌ LỖI ĐĂNG NHẬP BOT:", err?.message || 'Không xác định được lỗi đăng nhập.');
        console.error("👉 Nếu thấy 'disallowed intents': vào Discord Developer Portal → Bot → bật 'Server Members Intent' và 'Message Content Intent'.");
    });
}

// Chuyển tiếp DM dùng duy nhất handler có tùy chọn và cooldown ở phía trên.

async function renderBroadcastBuilder(interaction, draft) {
    const previewContainers = draft.embeds.map((e, idx) => {
        const c = new ContainerBuilder().setAccentColor(parseInt(e.color.replace("#", ""), 16));
        let text = "";
        if (e.title) text += "## " + e.title + "\n";
        text += e.description || "...";
        c.addTextDisplayComponents(new TextDisplayBuilder().setContent(text));

        if (e.image && typeof MediaGalleryBuilder !== 'undefined' && typeof MediaGalleryItemBuilder !== 'undefined') {
            try {
                if (e.image.startsWith('http://') || e.image.startsWith('https://')) {
                    c.addMediaGalleryComponents(
                        new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(e.image))
                    );
                }
            } catch {}
        }

        if (e.footer) {
            c.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true));
            c.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${e.footer}`));
        }

        c.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small).setDivider(true));
        const tags = [];
        tags.push(`Màu: ${e.color}`);
        if (e.image) tags.push('🖼️ Có ảnh');
        if (e.footer) tags.push('📝 Có footer');
        c.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# Bảng ${idx + 1}/${draft.embeds.length} • ${tags.join(' • ')}`));
        return preserveUi(c);
    });

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId("bc_add_embed").setLabel("➕ Thêm Bảng").setStyle(ButtonStyle.Primary).setDisabled(draft.embeds.length >= 4),
        new ButtonBuilder().setCustomId("bc_color_menu").setLabel("🎨 Đổi Màu Bảng Cuối").setStyle(ButtonStyle.Secondary).setDisabled(draft.embeds.length === 0),
        new ButtonBuilder().setCustomId("bc_remove").setLabel("🗑 Xóa Bảng Cuối").setStyle(ButtonStyle.Danger).setDisabled(draft.embeds.length === 0),
        new ButtonBuilder().setCustomId("bc_toggle_ping").setLabel(draft.pingEveryone ? "🔔 Tắt Ping @everyone" : "🔕 Bật Ping @everyone").setStyle(ButtonStyle.Secondary)
    );
    const rowSend = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId("bc_send").setLabel("🚀 PHÁT SÓNG NGAY").setStyle(ButtonStyle.Success).setDisabled(draft.embeds.length === 0)
    );

    const controlContainer = new ContainerBuilder().setAccentColor(0x2DD4BF);
    let controlText = `## 📢 Xưởng thông báo Mimi\n` +
        `**${draft.embeds.length}/4** bảng đã soạn · Nhắc mọi người: **${draft.pingEveryone ? "Bật" : "Tắt"}**\n` +
        `Xem lại nội dung và màu của từng bảng trước khi gửi.\n`;
    
    if (draft.embeds.length === 0) {
        controlText += `\n*Chưa có bảng nào! Hãy bấm **➕ Thêm Bảng** bên dưới để tạo mục thông báo đầu tiên.*`;
    }
    controlContainer.addTextDisplayComponents(new TextDisplayBuilder().setContent(controlText));
    controlContainer.addActionRowComponents(row);
    controlContainer.addActionRowComponents(rowSend);

    const payload = {
        components: [controlContainer, ...previewContainers],
        flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral
    };

    if (interaction.isMessageComponent?.() || interaction.isModalSubmit?.()) {
        await interaction.update({
            components: [controlContainer, ...previewContainers],
            flags: MessageFlags.IsComponentsV2
        }).catch(console.error);
    } else {
        await interaction.reply(payload).catch(console.error);
    }
}
