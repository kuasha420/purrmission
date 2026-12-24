import type {
  AutocompleteInteraction,
  ButtonInteraction,
  ChatInputCommandInteraction,
  Client,
  InteractionReplyOptions,
  Message,
  MessageEditOptions,
  User,
} from 'discord.js';

export type ReplyPayload = string | InteractionReplyOptions;
export type EditReplyPayload = string | MessageEditOptions;
export type AutocompleteChoice = { name: string; value: string };

export interface MockUserOptions {
  id?: string;
  tag?: string;
  bot?: boolean;
  createDM?: () => Promise<{ send: (payload: string | { content: string }) => Promise<unknown> }>;
}

export interface MockUserHandle {
  user: User;
  dmCalls: Array<string | { content: string }>;
}

export function createMockUser(options: MockUserOptions = {}): MockUserHandle {
  const dmCalls: Array<string | { content: string }> = [];
  const createDM =
    options.createDM ??
    (async () => ({
      send: async (payload: string | { content: string }) => {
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
