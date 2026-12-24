import type {
  APIEmbed,
  AutocompleteInteraction,
  ButtonInteraction,
  ChatInputCommandInteraction,
  Client,
  InteractionReplyOptions,
  Message,
  MessageCreateOptions,
  MessageEditOptions,
  User,
} from 'discord.js';

export type ReplyPayload = string | InteractionReplyOptions;
export type EditReplyPayload = string | MessageEditOptions;
export type DmPayload = string | MessageCreateOptions;
export type AutocompleteChoice = { name: string; value: string };

interface EmbedLike {
  title?: string | null;
  description?: string | null;
  fields?: Array<{ name?: string | null; value?: string | null }>;
  footer?: { text?: string | null } | null;
  data?: APIEmbed;
  toJSON?: () => APIEmbed;
}

/**
 * Flatten any Discord reply/DM/edit payload into searchable plain text containing `content`
 * plus every embed's `title`, `description`, `fields[].name`, `fields[].value`, and `footer.text`.
 */
export function extractDiscordText(payload: unknown): string {
  if (typeof payload === 'string') {
    return payload;
  }
  if (!payload || typeof payload !== 'object') {
    return '';
  }

  const record = payload as { content?: unknown; embeds?: unknown };
  const parts: string[] = [];

  if (typeof record.content === 'string' && record.content.length > 0) {
    parts.push(record.content);
  }

  if (Array.isArray(record.embeds)) {
    for (const rawEmbed of record.embeds) {
      if (!rawEmbed || typeof rawEmbed !== 'object') {
        continue;
      }
      const embedObj = rawEmbed as EmbedLike;
      const api: APIEmbed =
        typeof embedObj.toJSON === 'function'
          ? embedObj.toJSON()
          : (embedObj.data ?? (embedObj as APIEmbed));

      if (typeof api.title === 'string' && api.title.length > 0) {
        parts.push(api.title);
      }
      if (typeof api.description === 'string' && api.description.length > 0) {
        parts.push(api.description);
      }
      if (Array.isArray(api.fields)) {
        for (const field of api.fields) {
          if (typeof field.name === 'string' && field.name.length > 0) {
            parts.push(field.name);
          }
          if (typeof field.value === 'string' && field.value.length > 0) {
            parts.push(field.value);
          }
        }
      }
      if (api.footer && typeof api.footer.text === 'string' && api.footer.text.length > 0) {
        parts.push(api.footer.text);
      }
    }
  }

  return parts.join('\n');
}

export interface MockUserOptions {
  id?: string;
  tag?: string;
  bot?: boolean;
  createDM?: () => Promise<{ send: (payload: DmPayload) => Promise<unknown> }>;
}

export interface MockUserHandle {
  user: User;
  dmCalls: DmPayload[];
}

export function createMockUser(options: MockUserOptions = {}): MockUserHandle {
  const dmCalls: DmPayload[] = [];
  const createDM =
    options.createDM ??
    (async () => ({
      send: async (payload: DmPayload) => {
        dmCalls.push(payload);
        return {};
      },
    }));

  const user = {
    id: options.id ?? 'user-1',
    tag: options.tag ?? 'TestUser#0001',
    bot: options.bot ?? false,
    createDM,
  } as unknown as User;

  return { user, dmCalls };
}

export interface MockOptionsConfig {
  subcommandGroup?: string | null;
  subcommand?: string | null;
  strings?: Record<string, string | null | undefined>;
  booleans?: Record<string, boolean | null | undefined>;
  integers?: Record<string, number | null | undefined>;
  users?: Record<string, User | null | undefined>;
  focused?: { name: string; value: string };
}

export function createMockOptions(config: MockOptionsConfig = {}) {
  return {
    getSubcommandGroup: (_required?: boolean) => config.subcommandGroup ?? null,
    getSubcommand: (_required?: boolean) => config.subcommand ?? null,
    getString: (name: string, required?: boolean) => {
      const value = config.strings?.[name] ?? null;
      if (required && value === null) {
        throw new Error(`Missing required string option: ${name}`);
      }
      return value;
    },
    getBoolean: (name: string, required?: boolean) => {
      const value = config.booleans?.[name] ?? null;
      if (required && value === null) {
        throw new Error(`Missing required boolean option: ${name}`);
      }
      return value;
    },
    getInteger: (name: string, required?: boolean) => {
      const value = config.integers?.[name] ?? null;
      if (required && value === null) {
        throw new Error(`Missing required integer option: ${name}`);
      }
      return value;
    },
    getUser: (name: string, required?: boolean) => {
      const value = config.users?.[name] ?? null;
      if (required && value === null) {
        throw new Error(`Missing required user option: ${name}`);
      }
      return value;
    },
    getAttachment: (_name: string) => null,
    getFocused: (_full?: boolean) => config.focused ?? { name: 'unknown', value: '' },
  };
}

export interface MockClientOptions {
  ready?: boolean;
  tag?: string;
  fetchChannel?: (id: string) => Promise<unknown>;
  fetchUser?: (id: string) => Promise<unknown>;
}

export function createMockDiscordClient(options: MockClientOptions = {}): Client {
  return {
    isReady: () => options.ready ?? true,
    user: { tag: options.tag ?? 'TestBot#0000' },
    channels: { fetch: options.fetchChannel ?? (async () => null) },
    users: { fetch: options.fetchUser ?? (async () => null) },
    login: async () => 'token',
    destroy: () => {},
    on: () => {},
    once: () => {},
  } as unknown as Client;
}

export interface MockChatInputInteractionOptions {
  id?: string;
  commandName?: string;
  guildId?: string | null;
  user?: User;
  userId?: string;
  options?: MockOptionsConfig;
  client?: Client;
  replied?: boolean;
  deferred?: boolean;
  onReply?: (payload: ReplyPayload) => Promise<void> | void;
  onFollowUp?: (payload: ReplyPayload) => Promise<void> | void;
  onDeferReply?: (options?: { ephemeral?: boolean }) => Promise<void> | void;
  onEditReply?: (payload: EditReplyPayload) => Promise<void> | void;
}

export interface MockChatInputInteractionHandle {
  interaction: ChatInputCommandInteraction;
  userHandle: MockUserHandle;
  replyCalls: ReplyPayload[];
  followUpCalls: ReplyPayload[];
  deferReplyCalls: Array<{ ephemeral?: boolean }>;
  editReplyCalls: EditReplyPayload[];
}

export function createMockChatInputInteraction(
  config: MockChatInputInteractionOptions = {}
): MockChatInputInteractionHandle {
  const userHandle = config.user
    ? { user: config.user, dmCalls: [] }
    : createMockUser({ id: config.userId ?? 'user-1' });
  const replyCalls: ReplyPayload[] = [];
  const followUpCalls: ReplyPayload[] = [];
  const deferReplyCalls: Array<{ ephemeral?: boolean }> = [];
  const editReplyCalls: EditReplyPayload[] = [];

  let replied = config.replied ?? false;
  let deferred = config.deferred ?? false;

  const interactionObj = {
    id: config.id ?? 'interaction-1',
    commandName: config.commandName ?? 'test',
    guildId: config.guildId ?? 'guild-1',
    user: userHandle.user,
    client: config.client ?? createMockDiscordClient(),
    options: createMockOptions(config.options),
    isChatInputCommand: () => true,
    isAutocomplete: () => false,
    isButton: () => false,
    isRepliable: () => true,
    get replied() {
      return replied;
    },
    set replied(value: boolean) {
      replied = value;
    },
    get deferred() {
      return deferred;
    },
    set deferred(value: boolean) {
      deferred = value;
    },
    reply: async (payload: ReplyPayload) => {
      replyCalls.push(payload);
      replied = true;
      await config.onReply?.(payload);
      return {};
    },
    followUp: async (payload: ReplyPayload) => {
      followUpCalls.push(payload);
      replied = true;
      await config.onFollowUp?.(payload);
      return {};
    },
    deferReply: async (opts?: { ephemeral?: boolean }) => {
      deferReplyCalls.push(opts ?? {});
      deferred = true;
      await config.onDeferReply?.(opts);
      return {};
    },
    editReply: async (payload: EditReplyPayload) => {
      editReplyCalls.push(payload);
      replied = true;
      await config.onEditReply?.(payload);
      return {};
    },
  };

  return {
    interaction: interactionObj as unknown as ChatInputCommandInteraction,
    userHandle,
    replyCalls,
    followUpCalls,
    deferReplyCalls,
    editReplyCalls,
  };
}

export interface MockAutocompleteInteractionOptions {
  id?: string;
  commandName?: string;
  user?: User;
  userId?: string;
  options?: MockOptionsConfig;
}

export interface MockAutocompleteInteractionHandle {
  interaction: AutocompleteInteraction;
  respondCalls: AutocompleteChoice[][];
}

export function createMockAutocompleteInteraction(
  config: MockAutocompleteInteractionOptions = {}
): MockAutocompleteInteractionHandle {
  const user = config.user ?? createMockUser({ id: config.userId ?? 'user-1' }).user;
  const respondCalls: AutocompleteChoice[][] = [];

  const interactionObj = {
    id: config.id ?? 'auto-1',
    commandName: config.commandName ?? 'test',
    user,
    options: createMockOptions(config.options),
    isChatInputCommand: () => false,
    isAutocomplete: () => true,
    isButton: () => false,
    isRepliable: () => false,
    respond: async (choices: AutocompleteChoice[]) => {
      respondCalls.push(choices);
    },
  };

  return {
    interaction: interactionObj as unknown as AutocompleteInteraction,
    respondCalls,
  };
}

export interface MockButtonInteractionOptions {
  id?: string;
  customId: string;
  user?: User;
  userId?: string;
  client?: Client;
  embeds?: Message['embeds'];
  replied?: boolean;
  deferred?: boolean;
}

export interface MockButtonInteractionHandle {
  interaction: ButtonInteraction;
  replyCalls: ReplyPayload[];
  followUpCalls: ReplyPayload[];
  editReplyCalls: EditReplyPayload[];
  getDeferUpdateCount: () => number;
}

export function createMockButtonInteraction(
  config: MockButtonInteractionOptions
): MockButtonInteractionHandle {
  const user = config.user ?? createMockUser({ id: config.userId ?? 'guardian-1' }).user;
  const replyCalls: ReplyPayload[] = [];
  const followUpCalls: ReplyPayload[] = [];
  const editReplyCalls: EditReplyPayload[] = [];
  let deferUpdateCount = 0;
  let replied = config.replied ?? false;
  let deferred = config.deferred ?? false;

  const interactionObj = {
    id: config.id ?? 'btn-1',
    customId: config.customId,
    user,
    client: config.client ?? createMockDiscordClient(),
    message: { embeds: config.embeds ?? [] },
    isChatInputCommand: () => false,
    isAutocomplete: () => false,
    isButton: () => true,
    isRepliable: () => true,
    get replied() {
      return replied;
    },
    get deferred() {
      return deferred;
    },
    deferUpdate: async () => {
      deferUpdateCount += 1;
      deferred = true;
    },
    reply: async (payload: ReplyPayload) => {
      replyCalls.push(payload);
      replied = true;
      return {};
    },
    followUp: async (payload: ReplyPayload) => {
      followUpCalls.push(payload);
      replied = true;
      return {};
    },
    editReply: async (payload: EditReplyPayload) => {
      editReplyCalls.push(payload);
      replied = true;
      return {};
    },
  };

  return {
    interaction: interactionObj as unknown as ButtonInteraction,
    replyCalls,
    followUpCalls,
    editReplyCalls,
    getDeferUpdateCount: () => deferUpdateCount,
  };
}
