require("dotenv").config();
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  EmbedBuilder,
  MessageFlags
} = require("discord.js");
const axios = require("axios");

const client = new Client({
  intents: [GatewayIntentBits.Guilds]
});

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const CHANNEL_ID = process.env.DISCORD_CHANNEL_ID;
const DISCORD_USER_ID = process.env.DISCORD_USER_ID;
const ROBLOX_COOKIE = process.env.ROBLOX_COOKIE;
const PRIMARY_ROBLOX_USER_ID = process.env.ROBLOX_USER_ID ? parseInt(process.env.ROBLOX_USER_ID, 10) : 769284458;
const PING_ROLE_NAME = "Joh pingger";

// Map of userId (number) → per-user tracking state
// { id, name, lastStatus, inGameSince, lastSessionDurationMs, lastSessionLocation, lastGameLocation, lastOfflineTime }
const trackedUsers = new Map();

function getCheckInterval() {
  const now = new Date();
  // Get current hour in GMT+8
  const gmt8Hour = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Shanghai" })).getHours();
  // Daytime: 04:00–19:59 GMT+8 → 20 seconds
  if (gmt8Hour >= 4 && gmt8Hour <= 19) {
    return 20000;
  }
  // Nighttime: 20:00–23:59 and 00:00–03:59 GMT+8 → 10 seconds
  return 10000;
}

// Roblox presence types:
// 0 = Offline
// 1 = Online
// 2 = In Game
// 3 = In Studio

function createUserState(id, name) {
  return {
    id,
    name,
    lastStatus: null,
    inGameSince: null,
    lastSessionDurationMs: null,
    lastSessionLocation: null,
    lastGameLocation: null,
    lastOfflineTime: null
  };
}

const PRESENCE_LABELS = {
  0: "Offline",
  1: "Online (on the website)",
  2: "In Game",
  3: "In Roblox Studio"
};

function formatDuration(ms) {
  if (ms < 1000) return "0s";
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [];
  if (hours) parts.push(`${hours}h`);
  if (minutes) parts.push(`${minutes}m`);
  if (seconds || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}

async function getRobloxPresence(userId) {
  const headers = {
    "Content-Type": "application/json",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    ...(ROBLOX_COOKIE ? { "Cookie": `.ROBLOSECURITY=${ROBLOX_COOKIE}` } : {})
  };

  const payload = { userIds: [userId] };

  // Attempt 1: RoProxy
  try {
    console.debug(`[getRobloxPresence] Attempting RoProxy for userId`, userId);
    const res = await axios.post(
      "https://api.roProxy.xyz/presence/users",
      payload,
      { headers }
    );

    console.debug("[getRobloxPresence] Raw RoProxy response:", JSON.stringify(res.data, null, 2));

    const presence = res.data.userPresences[0];
    console.debug("[getRobloxPresence] Parsed presence object for userId", userId, ":", JSON.stringify(presence, null, 2));
    console.log("[getRobloxPresence] Endpoint used: RoProxy");

    return presence;
  } catch (err) {
    console.warn("[getRobloxPresence] RoProxy failed for userId", userId, "— status:", err.response?.status, "— message:", err.message, "— falling back to Roblox API");
  }

  // Attempt 2: Official Roblox API
  try {
    console.debug(`[getRobloxPresence] Attempting official Roblox API for userId`, userId);
    const res = await axios.post(
      "https://presence.roblox.com/v1/presence/users",
      payload,
      { headers }
    );

    console.debug("[getRobloxPresence] Raw Roblox API response:", JSON.stringify(res.data, null, 2));

    const presence = res.data.userPresences[0];
    console.debug("[getRobloxPresence] Parsed presence object for userId", userId, ":", JSON.stringify(presence, null, 2));
    console.log("[getRobloxPresence] Endpoint used: Roblox API (fallback)");

    return presence;
  } catch (err) {
    console.error("[getRobloxPresence] Roblox API fallback also failed for userId", userId, "— status:", err.response?.status, "— body:", JSON.stringify(err.response?.data, null, 2), "— message:", err.message);
    return null;
  }
}

function isOnline(presenceType) {
  return presenceType !== 0;
}

function formatPresence(presence) {
  const type = presence.userPresenceType;

  if (type === 0) {
    return "jah dead. gone. i sad.";
  }

  return "JAHH ROBLOX OMG YAYY";
}

async function findPingRole(guild) {
  try {
    const roles = await guild.roles.fetch();
    const target = PING_ROLE_NAME.toLowerCase();
    return roles.find((r) => r.name.toLowerCase() === target) || null;
  } catch (err) {
    console.error("Failed to fetch roles:", err.message);
    return null;
  }
}

async function checkUser() {
  const channel = await client.channels.fetch(CHANNEL_ID);
  if (!channel) return;

  const role = channel.guild ? await findPingRole(channel.guild) : null;
  if (!role) {
    console.warn(`Role "${PING_ROLE_NAME}" not found, falling back to user mention`);
  }
  const mention = role ? `<@&${role.id}>` : `<@${DISCORD_USER_ID}>`;
  const allowedMentions = {
    users: role ? [] : [DISCORD_USER_ID],
    roles: role ? [role.id] : []
  };

  for (const [userId, state] of trackedUsers) {
    const presence = await getRobloxPresence(userId);
    if (!presence) continue;

    console.debug(`[checkUser] Full presence object for "${state.name}" (${userId}):`, JSON.stringify(presence, null, 2));

    const currentStatus = presence.userPresenceType;
    const currentlyOnline = isOnline(currentStatus);
    const wasOnline = state.lastStatus !== null ? isOnline(state.lastStatus) : null;

    console.log(`[${new Date().toLocaleTimeString()}] "${state.name}" Presence: ${currentStatus}`);

    const wentOffline = wasOnline === true && currentlyOnline === false;

    if (wentOffline) {
      state.lastOfflineTime = Date.now();
    }

    const enteredGame = state.lastStatus !== 2 && currentStatus === 2;
    const leftGame = state.lastStatus === 2 && currentStatus !== 2;

    if (enteredGame) {
      state.inGameSince = Date.now();
      state.lastSessionLocation = presence.lastLocation || null;
      state.lastGameLocation = presence.lastLocation || null;
    }

    if (leftGame && state.inGameSince) {
      state.lastSessionDurationMs = Date.now() - state.inGameSince;
      state.lastSessionLocation = state.lastSessionLocation;
      state.inGameSince = null;
    }

    const websiteOnline = state.lastStatus === 0 && currentStatus === 1;

    if (websiteOnline || enteredGame || leftGame) {
      if (websiteOnline) {
        await channel.send({
          content: `${mention} **${state.name}** ON WEBSITE.`,
          allowedMentions
        });
      }

      if (enteredGame) {
        await channel.send({
          content: `${mention} **${state.name}** PLAYING ${presence.lastLocation}.`,
          allowedMentions
        });
      }

      if (leftGame) {
        await channel.send({
          content: `${mention} **${state.name}** left the game. :(`,
          allowedMentions
        });
      }
    }

    state.lastStatus = currentStatus;
  }
}

async function getRobloxUserIdFromUsername(username) {
  const headers = {
    "Content-Type": "application/json",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    ...(ROBLOX_COOKIE ? { "Cookie": `.ROBLOSECURITY=${ROBLOX_COOKIE}` } : {})
  };

  // Attempt 1: RoProxy
  try {
    console.debug(`[getRobloxUserIdFromUsername] Attempting RoProxy for username`, username);
    const res = await axios.post(
      "https://api.roProxy.xyz/users/v1/usernames/users",
      { usernames: [username], excludeBannedUsers: false },
      { headers }
    );
    const user = res.data.data?.[0];
    if (user) {
      console.log(`[getRobloxUserIdFromUsername] Resolved "${username}" → ${user.id} via RoProxy`);
      return { id: user.id, name: user.name };
    }
  } catch (err) {
    console.warn(`[getRobloxUserIdFromUsername] RoProxy failed — ${err.message} — falling back to Roblox API`);
  }

  // Attempt 2: Official Roblox API
  try {
    console.debug(`[getRobloxUserIdFromUsername] Attempting official Roblox API for username`, username);
    const res = await axios.post(
      "https://users.roblox.com/v1/usernames/users",
      { usernames: [username], excludeBannedUsers: false },
      { headers }
    );
    const user = res.data.data?.[0];
    if (user) {
      console.log(`[getRobloxUserIdFromUsername] Resolved "${username}" → ${user.id} via Roblox API`);
      return { id: user.id, name: user.name };
    }
  } catch (err) {
    console.error(`[getRobloxUserIdFromUsername] Roblox API fallback also failed — ${err.message}`);
  }

  return null;
}

const statusCommand = new SlashCommandBuilder()
  .setName("status")
  .setDescription("Check the current Roblox presence of a tracked user")
  .addStringOption((option) =>
    option
      .setName("username")
      .setDescription("Roblox username to check (defaults to primary tracked user)")
      .setRequired(false)
  );

const adduserCommand = new SlashCommandBuilder()
  .setName("adduser")
  .setDescription("Add a Roblox user to the tracking list (owner or Joh pingger role only)")
  .addStringOption((option) =>
    option
      .setName("username")
      .setDescription("The Roblox username to start tracking")
      .setRequired(true)
  );

const statusUserCommand = new SlashCommandBuilder()
  .setName("statususer")
  .setDescription("Check the current Roblox presence of any user by username")
  .addStringOption((option) =>
    option
      .setName("username")
      .setDescription("The Roblox username to look up")
      .setRequired(true)
  );

const lastplayedCommand = new SlashCommandBuilder()
  .setName("lastplayed")
  .setDescription("Check what game the watched user is currently in (or last played)");

const lastloginCommand = new SlashCommandBuilder()
  .setName("lastlogin")
  .setDescription("Check when the watched user last logged in");

const setuserCommand = new SlashCommandBuilder()
  .setName("setuser")
  .setDescription("Change which Roblox user the bot monitors (owner only)")
  .addStringOption((option) =>
    option
      .setName("username")
      .setDescription("The Roblox username to start tracking")
      .setRequired(true)
  );

const trackedusersCommand = new SlashCommandBuilder()
  .setName("trackedusers")
  .setDescription("List all Roblox users currently being tracked by the bot");

async function registerCommands(guildId) {
  const rest = new REST({ version: "10" }).setToken(DISCORD_TOKEN);

  try {
    await rest.put(
      Routes.applicationGuildCommands(client.user.id, guildId),
      { body: [statusCommand.toJSON(), adduserCommand.toJSON(), statusUserCommand.toJSON(), lastloginCommand.toJSON(), lastplayedCommand.toJSON(), setuserCommand.toJSON(), trackedusersCommand.toJSON()] }
    );
    console.log(`Registered /status, /adduser, /statususer, /lastlogin, /lastplayed, /setuser, and /trackedusers in guild ${guildId}`);
  } catch (err) {
    console.error("Failed to register slash commands:", err);
  }
}

client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  if (interaction.commandName === "status") {
    await interaction.deferReply();

    const usernameOpt = interaction.options.getString("username");

    let targetState = null;
    let targetId = null;

    if (usernameOpt) {
      // Look up by username among tracked users first, then fall back to API lookup
      const lowerOpt = usernameOpt.toLowerCase();
      for (const [uid, state] of trackedUsers) {
        if (state.name.toLowerCase() === lowerOpt) {
          targetState = state;
          targetId = uid;
          break;
        }
      }
      if (!targetState) {
        // Not in tracked list — resolve via API and show live status
        const resolved = await getRobloxUserIdFromUsername(usernameOpt);
        if (!resolved) {
          await interaction.editReply(`Could not find a Roblox user with the username \`${usernameOpt}\`.`);
          return;
        }
        const presence = await getRobloxPresence(resolved.id);
        if (!presence) {
          await interaction.editReply(`Found user **${resolved.name}** but could not fetch their presence right now.`);
          return;
        }
        const type = presence.userPresenceType;
        let reply;
        if (type === 0) reply = `**${resolved.name}** is offline.`;
        else if (type === 1) reply = `**${resolved.name}** is online (on the Roblox website).`;
        else if (type === 2) reply = `**${resolved.name}** is in-game: **${presence.lastLocation || "Unknown Game"}**.`;
        else if (type === 3) reply = `**${resolved.name}** is in Roblox Studio.`;
        else reply = `**${resolved.name}** has an unknown presence status.`;
        await interaction.editReply(reply);
        return;
      }
    } else {
      // Default to primary tracked user (first entry in the map)
      const first = trackedUsers.values().next().value;
      if (!first) {
        await interaction.editReply("No users are currently being tracked.");
        return;
      }
      targetState = first;
      targetId = first.id;
    }

    const presence = await getRobloxPresence(targetId);
    if (!presence) {
      await interaction.editReply("Could not fetch Roblox presence right now.");
      return;
    }

    let reply;
    const name = targetState.name;

    if (presence.userPresenceType === 0) {
      reply = `**${name}** is offline.`;
    } else if (presence.userPresenceType === 2) {
      const gameName = presence.lastLocation || targetState.lastGameLocation || "Unknown Game";
      reply = `**${name}** is in-game: **${gameName}**.`;
    } else if (presence.userPresenceType === 1) {
      reply = `**${name}** is online (on the Roblox website).`;
    } else if (presence.userPresenceType === 3) {
      reply = `**${name}** is in Roblox Studio.`;
    } else {
      reply = `**${name}** has an unknown presence status.`;
    }

    await interaction.editReply(reply);
  }

  if (interaction.commandName === "statususer") {
    await interaction.deferReply();

    const username = interaction.options.getString("username");

    const resolved = await getRobloxUserIdFromUsername(username);
    if (!resolved) {
      await interaction.editReply(`Could not find a Roblox user with the username \`${username}\`.`);
      return;
    }

    const presence = await getRobloxPresence(resolved.id);
    if (!presence) {
      await interaction.editReply(`Found user **${resolved.name}** but could not fetch their presence right now.`);
      return;
    }

    let reply;
    const type = presence.userPresenceType;

    if (type === 0) {
      reply = `**${resolved.name}** is offline.`;
    } else if (type === 1) {
      reply = `**${resolved.name}** is online (on the Roblox website).`;
    } else if (type === 2) {
      const gameName = presence.lastLocation || "Unknown Game";
      reply = `**${resolved.name}** is in-game: **${gameName}**.`;
    } else if (type === 3) {
      reply = `**${resolved.name}** is in Roblox Studio.`;
    } else {
      reply = `**${resolved.name}** has an unknown presence status.`;
    }

    await interaction.editReply(reply);
  }

  if (interaction.commandName === "adduser") {
    // Allow DISCORD_USER_ID or members with the "Joh pingger" role
    const isOwner = interaction.user.id === DISCORD_USER_ID;
    const pingRole = interaction.guild ? await findPingRole(interaction.guild) : null;
    const hasPingRole = pingRole ? interaction.member?.roles?.cache?.has(pingRole.id) : false;

    if (!isOwner && !hasPingRole) {
      await interaction.reply({
        content: "You don't have permission to use this command.",
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    await interaction.deferReply();

    const username = interaction.options.getString("username");

    const resolved = await getRobloxUserIdFromUsername(username);
    if (!resolved) {
      await interaction.editReply(`Could not find a Roblox user with the username \`${username}\`.`);
      return;
    }

    if (trackedUsers.has(resolved.id)) {
      await interaction.editReply(`Already tracking **${resolved.name}** (ID: \`${resolved.id}\`).`);
      return;
    }

    const state = createUserState(resolved.id, resolved.name);

    // Fetch initial presence to seed state
    const presence = await getRobloxPresence(resolved.id);
    if (presence) {
      state.lastStatus = presence.userPresenceType;
      if (state.lastStatus === 2) {
        state.inGameSince = Date.now();
        state.lastSessionLocation = presence.lastLocation || null;
        state.lastGameLocation = presence.lastLocation || null;
      }
      const currentLabel = PRESENCE_LABELS[presence.userPresenceType] || "Unknown";
      console.log(`[adduser] Added "${resolved.name}" (${resolved.id}) — initial presence: ${currentLabel}`);
      trackedUsers.set(resolved.id, state);
      await interaction.editReply(`Now tracking **${resolved.name}** (ID: \`${resolved.id}\`) — currently **${currentLabel}**.`);
    } else {
      trackedUsers.set(resolved.id, state);
      console.log(`[adduser] Added "${resolved.name}" (${resolved.id}) — could not fetch initial presence`);
      await interaction.editReply(`Now tracking **${resolved.name}** (ID: \`${resolved.id}\`) — could not fetch initial presence.`);
    }
  }

  if (interaction.commandName === "lastlogin") {
    await interaction.deferReply();

    // Use primary tracked user
    const primaryState = trackedUsers.values().next().value;
    const primaryId = primaryState ? primaryState.id : PRIMARY_ROBLOX_USER_ID;

    const presence = await getRobloxPresence(primaryId);
    if (!presence) {
      await interaction.editReply("Could not fetch Roblox presence right now.");
      return;
    }

    if (presence.userPresenceType !== 0) {
      await interaction.editReply("Currently online.");
      return;
    }

    // lastOnline is an ISO 8601 timestamp of when the user last went offline
    if (!presence.lastOnline) {
      await interaction.editReply("No last login data available.");
      return;
    }

    const lastOnlineMs = new Date(presence.lastOnline).getTime();
    if (isNaN(lastOnlineMs)) {
      await interaction.editReply("Could not parse last login time.");
      return;
    }

    const timeAgo = Date.now() - lastOnlineMs;
    const formatted = formatDuration(timeAgo);
    await interaction.editReply(`Last login: ${formatted} ago`);
  }

  if (interaction.commandName === "lastplayed") {
    await interaction.deferReply();

    // Use primary tracked user
    const primaryState = trackedUsers.values().next().value;
    const primaryId = primaryState ? primaryState.id : PRIMARY_ROBLOX_USER_ID;

    const presence = await getRobloxPresence(primaryId);
    if (!presence) {
      await interaction.editReply("Could not fetch Roblox presence right now.");
      return;
    }

    if (presence.userPresenceType === 2) {
      const gameName = presence.lastLocation || "Unknown Game";
      await interaction.editReply(`Currently in-game: **${gameName}**.`);
      return;
    }

    const gameName = presence.lastLocation;
    if (!gameName) {
      await interaction.editReply("Not currently in a game.");
      return;
    }

    await interaction.editReply(`Not currently in a game. Last played: **${gameName}**.`);
  }

  if (interaction.commandName === "trackedusers") {
    await interaction.deferReply();

    if (trackedUsers.size === 0) {
      await interaction.editReply("No users are currently being tracked.");
      return;
    }

    const presenceEmoji = {
      0: "⚫",
      1: "🟢",
      2: "🎮",
      3: "🛠️"
    };

    const presenceLabel = {
      0: "Offline",
      1: "Online (website)",
      2: "In Game",
      3: "In Studio"
    };

    const lines = [];
    for (const [userId, state] of trackedUsers) {
      const statusType = state.lastStatus;
      const emoji = presenceEmoji[statusType] ?? "❓";
      const label = presenceLabel[statusType] ?? "Unknown";
      lines.push(`${emoji} **${state.name}** — \`${userId}\` — ${label}`);
    }

    const embed = new EmbedBuilder()
      .setTitle("Tracked Roblox Users")
      .setDescription(lines.join("\n"))
      .setColor(0x5865f2)
      .setFooter({ text: `${trackedUsers.size} user${trackedUsers.size === 1 ? "" : "s"} tracked` })
      .setTimestamp();

    await interaction.editReply({ embeds: [embed] });
  }

  if (interaction.commandName === "setuser") {
    // Allow DISCORD_USER_ID or members with the "Joh pingger" role
    const isOwner = interaction.user.id === DISCORD_USER_ID;
    const pingRole = interaction.guild ? await findPingRole(interaction.guild) : null;
    const hasPingRole = pingRole ? interaction.member?.roles?.cache?.has(pingRole.id) : false;

    if (!isOwner && !hasPingRole) {
      await interaction.reply({
        content: "You don't have permission to use this command.",
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    await interaction.deferReply();

    const username = interaction.options.getString("username");

    const resolved = await getRobloxUserIdFromUsername(username);
    if (!resolved) {
      await interaction.editReply(`Could not find a Roblox user with the username \`${username}\`. No changes made.`);
      return;
    }

    // Clear all tracked users and set the new primary user
    trackedUsers.clear();
    const newState = createUserState(resolved.id, resolved.name);

    console.log(`[setuser] Cleared tracked users. New primary: "${resolved.name}" (${resolved.id})`);

    // Fetch initial presence for the new user
    const presence = await getRobloxPresence(resolved.id);
    if (presence) {
      newState.lastStatus = presence.userPresenceType;
      if (newState.lastStatus === 2) {
        newState.inGameSince = Date.now();
        newState.lastSessionLocation = presence.lastLocation || null;
        newState.lastGameLocation = presence.lastLocation || null;
      }
      const currentLabel = PRESENCE_LABELS[presence.userPresenceType] || "Unknown";
      console.log(`[setuser] Initial presence for "${resolved.name}": ${currentLabel}`);
      trackedUsers.set(resolved.id, newState);
      await interaction.editReply(`Now tracking **${resolved.name}** (ID: \`${resolved.id}\`) — currently **${currentLabel}**.`);
    } else {
      trackedUsers.set(resolved.id, newState);
      await interaction.editReply(`Now tracking **${resolved.name}** (ID: \`${resolved.id}\`) — could not fetch initial presence.`);
    }
  }
});

client.once("ready", async () => {
  console.log(`Logged in as ${client.user.tag}`);

  console.log(`[Startup] Using RoProxy for presence requests (fallback: official Roblox API) — authentication: ${ROBLOX_COOKIE ? "cookie set (.ROBLOSECURITY)" : "none (ROBLOX_COOKIE not set)"}.`);

  let channel = null;
  try {
    channel = await client.channels.fetch(CHANNEL_ID);
    if (channel && channel.guildId) {
      await registerCommands(channel.guildId);
    }
  } catch (err) {
    console.error("Failed to fetch channel for command registration:", err);
  }

  // Initialize primary tracked user
  const primaryState = createUserState(PRIMARY_ROBLOX_USER_ID, "JOHAAAA");
  const initialPresence = await getRobloxPresence(PRIMARY_ROBLOX_USER_ID);
  if (initialPresence) {
    primaryState.lastStatus = initialPresence.userPresenceType;
    console.log(`Initial status for primary user: ${primaryState.lastStatus}`);
    if (primaryState.lastStatus === 2) {
      primaryState.inGameSince = Date.now();
      primaryState.lastSessionLocation = initialPresence.lastLocation || null;
      primaryState.lastGameLocation = initialPresence.lastLocation || null;
    }
  }
  trackedUsers.set(PRIMARY_ROBLOX_USER_ID, primaryState);

  if (channel) {
    try {
      const currentLabel = initialPresence
        ? PRESENCE_LABELS[initialPresence.userPresenceType] || "Unknown"
        : "Unknown";
      await channel.send({
        content: `Now watching **${primaryState.name}** — currently **${currentLabel}**. You'll be pinged on online/offline changes.`,
        allowedMentions: { parse: [] }
      });
    } catch (err) {
      console.error("Failed to send startup message:", err.message);
    }
  }

  let currentInterval = getCheckInterval();
  console.log(`[Interval] Starting with check interval: ${currentInterval}ms`);

  const scheduleNext = () => {
    const interval = getCheckInterval();
    if (interval !== currentInterval) {
      console.log(`[Interval] Switching check interval: ${currentInterval}ms → ${interval}ms`);
      currentInterval = interval;
    }
    setTimeout(async () => {
      await checkUser();
      scheduleNext();
    }, currentInterval);
  };

  scheduleNext();
});

client.login(DISCORD_TOKEN);
