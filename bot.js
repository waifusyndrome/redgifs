/**
 * RedGifs Auto-Posting Discord Bot
 * Node.js 18+
 */

require("dotenv").config();

const {
  Client,
  GatewayIntentBits,
  SlashCommandBuilder,
  EmbedBuilder,
  PermissionsBitField,
  REST,
  Routes
} = require("discord.js");

const fs = require("fs");
const path = require("path");

const fetch = (...args) =>
  import("node-fetch").then(({ default: fetch }) => fetch(...args));

/* ================= CONFIG ================= */

const CONFIG = {
  DISCORD_TOKEN: process.env.DISCORD_TOKEN,
  CLIENT_ID: process.env.CLIENT_ID,

  POST_INTERVAL_MS: 15 * 60 * 1000,
  MAX_SEEN_IDS: 200
};

if (!CONFIG.DISCORD_TOKEN || !CONFIG.CLIENT_ID) {
  console.error("❌ Missing DISCORD_TOKEN or CLIENT_ID in .env");
  process.exit(1);
}

/* ================= STORAGE ================= */

const AUTPOST_FILE = path.join(__dirname, "autopost.json");

function loadAutoPostChannels() {
  if (!fs.existsSync(AUTPOST_FILE)) return new Map();

  try {
    const raw = fs.readFileSync(AUTPOST_FILE, "utf8");
    const obj = JSON.parse(raw);
    return new Map(Object.entries(obj));
  } catch (err) {
    console.error("❌ Failed to load autopost.json:", err);
    return new Map();
  }
}

function saveAutoPostChannels(map) {
  try {
    const obj = Object.fromEntries(map);
    fs.writeFileSync(AUTPOST_FILE, JSON.stringify(obj, null, 2));
  } catch (err) {
    console.error("❌ Failed to save autopost.json:", err);
  }
}

/* ================= CLIENT ================= */

const client = new Client({
  intents: [GatewayIntentBits.Guilds]
});

/* ================= REDGIFS TOKEN CACHE ================= */

let redgifsToken = null;
let tokenExpiresAt = 0;

async function getRedGifsToken() {
  if (redgifsToken && Date.now() < tokenExpiresAt) return redgifsToken;

  const res = await fetch("https://api.redgifs.com/v2/auth/temporary", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "DiscordBot"
    }
  });

  const data = await res.json();
  if (!data?.token) throw new Error("RedGifs token fetch failed");

  redgifsToken = data.token;
  tokenExpiresAt = Date.now() + 23 * 60 * 60 * 1000;
  return redgifsToken;
}

/* ================= DUPLICATE PREVENTION ================= */

const seenGifIds = new Set();

function markSeen(id) {
  seenGifIds.add(id);
  if (seenGifIds.size > CONFIG.MAX_SEEN_IDS) {
    const oldest = seenGifIds.values().next().value;
    seenGifIds.delete(oldest);
  }
}

function isDuplicate(id) {
  return seenGifIds.has(id);
}

/* ================= REDGIFS FETCH ================= */

async function fetchRandomRedGif(tag) {
  const token = await getRedGifsToken();

  const res = await fetch(
    `https://api.redgifs.com/v2/gifs/search?search_text=${encodeURIComponent(
      tag
    )}&count=50`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        "User-Agent": "DiscordBot"
      }
    }
  );

  const data = await res.json();
  if (!data?.gifs?.length) return null;

  const shuffled = data.gifs.sort(() => 0.5 - Math.random());

  for (const gif of shuffled) {
    if (!isDuplicate(gif.id)) return gif;
  }

  return null;
}

/* ================= AUTPOST STATE ================= */

// channelId -> tag (persistent)
const autoPostChannels = loadAutoPostChannels();

/* ================= AUTO POST LOOP ================= */

setInterval(async () => {
  for (const [channelId, tag] of autoPostChannels.entries()) {
    try {
      const channel = await client.channels.fetch(channelId);
      if (!channel || !channel.nsfw) continue;

      const gif = await fetchRandomRedGif(tag);
      if (!gif) continue;

      const videoUrl =
        gif.urls?.hd || gif.urls?.sd || gif.urls?.low;
      if (!videoUrl) continue;

      markSeen(gif.id);

      const embed = new EmbedBuilder()
        .setTitle(gif.title || "RedGifs")
        .setDescription(`**Tag:** ${tag}\n[⬇️ Download video](${videoUrl})`)
        .setVideo(videoUrl)
        .setFooter({ text: "Source: redgifs.com" });

      await channel.send({ embeds: [embed] });
    } catch (err) {
      console.error("Auto-post error:", err.message);
    }
  }
}, CONFIG.POST_INTERVAL_MS);

/* ================= SLASH COMMAND ================= */

const commands = [
  new SlashCommandBuilder()
    .setName("autopost")
    .setDescription("Manage RedGifs auto-posting")
    .addSubcommand(sub =>
      sub
        .setName("start")
        .setDescription("Start auto-posting in this channel")
        .addStringOption(opt =>
          opt
            .setName("tag")
            .setDescription("RedGifs search tag")
            .setRequired(true)
        )
    )
    .addSubcommand(sub =>
      sub
        .setName("stop")
        .setDescription("Stop auto-posting in this channel")
    )
].map(cmd => cmd.toJSON());

/* ================= COMMAND HANDLER ================= */

client.on("interactionCreate", async interaction => {
  if (!interaction.isChatInputCommand()) return;
  if (interaction.commandName !== "autopost") return;

  if (
    !interaction.member.permissions.has(
      PermissionsBitField.Flags.ManageGuild
    )
  ) {
    return interaction.reply({
      content: "❌ You need **Manage Server** permissions.",
      ephemeral: true
    });
  }

  if (!interaction.channel.nsfw) {
    return interaction.reply({
      content: "❌ Auto-posting is NSFW-only.",
      ephemeral: true
    });
  }

  const sub = interaction.options.getSubcommand();

  if (sub === "start") {
    const tag = interaction.options.getString("tag").toLowerCase();
    autoPostChannels.set(interaction.channel.id, tag);
    saveAutoPostChannels(autoPostChannels);

    return interaction.reply(
      `✅ Auto-posting started in this channel with tag **${tag}**`
    );
  }

  if (sub === "stop") {
    autoPostChannels.delete(interaction.channel.id);
    saveAutoPostChannels(autoPostChannels);

    return interaction.reply(
      "🛑 Auto-posting stopped in this channel."
    );
  }
});

/* ================= READY ================= */

client.once("ready", async () => {
  console.log(`🤖 Logged in as ${client.user.tag}`);
  console.log(
    `📦 Loaded ${autoPostChannels.size} persistent auto-post channel(s)`
  );

  const rest = new REST({ version: "10" }).setToken(CONFIG.DISCORD_TOKEN);
  await rest.put(
    Routes.applicationCommands(CONFIG.CLIENT_ID),
    { body: commands }
  );

  console.log("✅ Slash commands registered");
});

/* ================= LOGIN ================= */

client.login(CONFIG.DISCORD_TOKEN);