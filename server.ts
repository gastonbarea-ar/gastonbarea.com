import express from 'express';
import dotenv from 'dotenv';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';
import { createClient } from '@supabase/supabase-js';
import {
  sendProposalAutomation,
  sendContactAutomation,
  sendTestTransactionalEmail,
  sendOfficialQuoteEmail,
  sendProjectKickoffEmail,
  sendAiStudyEmail,
  sendBookingConfirmationEmail,
  buildGoogleCalendarInviteUrl,
  getBookingTypeLabel,
  getEmailConfigStatus,
  sendExecutiveDigestEmail,
} from './src/services/emailAutomation.ts';
import {
  AgentActivityLog,
  AgentConversation,
  AutopilotConfig,
  DEFAULT_AUTOPILOT_CONFIG,
  VipEscalationItem,
} from './src/types/autopilot.ts';
import {
  compileDailyExecutiveDigest,
  computeAutopilotMetrics,
  evaluateFollowUpCandidates,
  evaluateSelfHealingAlert,
  processInboundAutonomousMessage,
} from './src/services/autopilotEngine.ts';
import { generateProxmoxAndN8nBlueprints } from './src/services/proxmoxBlueprints.ts';
import {
  getWhatsAppConfig,
  getWhatsAppPublicStatus,
  setRuntimeWhatsAppConfig,
  dispatchWhatsAppMessage,
  normalizePhoneE164,
} from './src/services/whatsappAutomation.ts';
import {
  SITE_CONFIG,
  DEFAULT_BOOKING_AVAILABILITY,
  BookingAvailabilityConfig,
} from './src/data/siteConfig.ts';
import { INITIAL_BLOG_POSTS } from './src/data/blogData.ts';
import {
  DEFAULT_PAYMENT_CONFIG,
  INITIAL_CRM_OPPORTUNITIES,
  INITIAL_CRM_QUOTES,
  INITIAL_CRM_PAYMENTS,
  INITIAL_CRM_COMPANIES,
  INITIAL_CRM_CONTACTS,
  INITIAL_ARN_SERVICE_STOCK,
} from './src/data/crmTemplates.ts';
import {
  CLIENT_ACCOUNTS,
  INITIAL_CLIENT_PROJECTS,
  INITIAL_CONSULTING_INQUIRIES,
  INITIAL_SUPPORT_TICKETS,
  INITIAL_CONSULTING_BOOKINGS,
} from './src/data/clientPortalData.ts';
import {
  matchWebSolution,
  generateRuleBasedProposal,
  maskEmail,
  buildCustomSolutionBlueprint,
} from './src/lib/domainLogic.ts';
import {
  parseNaturalArnCommand,
  buildAutonomous404020Quote,
  computeArnRelationshipNodes,
  getServiceCategoryDefaultTitle,
  calculateEmployeeTierPricing,
  matchServiceFromStock,
  ParsedArnCommand,
} from './src/utils/arnEngine.ts';
import {
  runArnAutonomousAgent,
  ArnAgentTrace,
  callGroqCloudLpu,
  PreferredAiEngine,
} from './src/services/arnAgentOrchestrator.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

// Security Headers, CORS Allowlist & Preflight Handling for cloud preview and production runtimes
const ALLOWED_EXACT_ORIGINS = new Set(
  [
    'https://gastonbarea.com',
    'https://www.gastonbarea.com',
    'https://gastonbarea.com.ar',
    'https://www.gastonbarea.com.ar',
    'http://localhost:3000',
    'http://localhost:5173',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:5173',
    process.env.APP_URL,
  ].filter(Boolean) as string[]
);

function isAllowedOrigin(origin?: string): boolean {
  if (!origin) return true;
  if (ALLOWED_EXACT_ORIGINS.has(origin)) return true;
  try {
    const parsed = new URL(origin);
    if (
      parsed.hostname.endsWith('.gastonbarea.com') ||
      parsed.hostname.endsWith('.vercel.app') ||
      parsed.hostname.endsWith('.run.app')
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && isAllowedOrigin(origin)) {
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Vary', 'Origin');
  }
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
  res.header(
    'Access-Control-Allow-Headers',
    'Origin, X-Requested-With, Content-Type, Accept, Authorization, x-client-token, x-client-email, x-admin-token, x-admin-passkey'
  );
  res.header('X-Content-Type-Options', 'nosniff');
  res.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.header('X-XSS-Protection', '1; mode=block');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

app.use(express.json({ limit: '1mb' }));

// Initialize Gemini Client
const apiKey = process.env.GEMINI_API_KEY;
let ai: GoogleGenAI | null = null;

if (apiKey) {
  ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

// Server-side private Supabase Client (Supports manual env vars + Vercel-Supabase official integration vars)
const supabaseUrl =
  process.env.SUPABASE_URL ||
  process.env.NEXT_PUBLIC_SUPABASE_URL ||
  process.env.VITE_SUPABASE_URL;
const supabaseKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
  process.env.VITE_SUPABASE_ANON_KEY;

const supabase =
  supabaseUrl && supabaseKey && !supabaseUrl.includes('your-project-id')
    ? createClient(supabaseUrl, supabaseKey)
    : null;

// Cloud Health & Infrastructure Diagnostic Endpoints
app.get(['/api/health', '/health', '/api/infrastructure/status'], async (_req, res) => {
  let supabaseConnected = false;
  let supabaseError: string | null = null;
  let schemaTablesReady = false;

  let projectHost: string | null = null;
  if (supabaseUrl && !supabaseUrl.includes('your-project-id')) {
    try {
      projectHost = new URL(supabaseUrl).host;
    } catch {
      projectHost = 'configured';
    }
  }

  if (supabase) {
    try {
      const { error: settingsErr } = await supabase
        .from('site_settings')
        .select('id')
        .limit(1);

      if (!settingsErr) {
        supabaseConnected = true;
        schemaTablesReady = true;
        await ensureSupabaseSeeded();
      } else if (
        settingsErr.code === '42P01' ||
        settingsErr.code === 'PGRST205' ||
        settingsErr.message?.includes('does not exist') ||
        settingsErr.message?.includes('schema cache')
      ) {
        // Connected to Supabase instance, but schema.sql hasn't been executed yet
        supabaseConnected = true;
        schemaTablesReady = false;
        supabaseError =
          'Conectado exitosamente a Supabase (' +
          (projectHost || 'activo') +
          '), pero las tablas aún no fueron creadas. Ejecutá supabase/schema.sql en el SQL Editor de Supabase.';
      } else {
        supabaseError = settingsErr.message;
      }
    } catch (err: any) {
      supabaseError = err?.message || 'No se pudo conectar al servidor de Supabase (verificar si está activo).';
    }
  }

  res.status(200).json({
    status: 'ok',
    service: 'gastonbarea.com',
    environment: process.env.NODE_ENV || 'development',
    runtime: process.env.VERCEL ? 'vercel-serverless' : 'node-server',
    infrastructure: {
      supabase: {
        configured: Boolean(supabase),
        connected: supabaseConnected,
        schemaTablesReady,
        persistenceMode: supabaseConnected && schemaTablesReady ? 'postgresql_live' : 'in_memory_fallback',
        projectHost: projectHost ? 'configured' : null,
        keyType: process.env.SUPABASE_SERVICE_ROLE_KEY
          ? 'service_role'
          : process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY
          ? 'anon'
          : 'none',
        diagnostic: supabaseError ? 'schema_pending' : null,
      },
      geminiAi: {
        configured: Boolean(apiKey),
      },
      emailService: {
        configured: getEmailConfigStatus().configured,
        provider: getEmailConfigStatus().provider,
        fromEmail: getEmailConfigStatus().fromEmail,
        fromName: getEmailConfigStatus().fromName,
        domain: getEmailConfigStatus().domain,
      },
      senderEmail: {
        configured: getEmailConfigStatus().configured,
        provider: getEmailConfigStatus().provider,
        fromEmail: getEmailConfigStatus().fromEmail,
        domain: getEmailConfigStatus().domain,
      },
      whatsappBusiness: getWhatsAppPublicStatus(),
      agentOrchestrator: {
        architecture: 'StateGraph-TS-4-Node',
        costTier: '$0 Free Tier (Gemini API + Groq Cloud + StateGraph TS)',
        geminiFunctionCalling: Boolean(apiKey),
        groqFailoverConfigured: Boolean(process.env.GROQ_API_KEY),
        n8nWebhookBridgeConfigured: Boolean(
          process.env.N8N_WEBHOOK_URL || process.env.WHATSAPP_WEBHOOK_URL
        ),
      },
    },
    timestamp: new Date().toISOString(),
  });
});

// Dynamic In-Memory Cache (Synched with Supabase when available)
let cachedSiteConfig = { ...SITE_CONFIG };
let cachedBlogPosts = [...INITIAL_BLOG_POSTS];
let cachedOpportunities = [...INITIAL_CRM_OPPORTUNITIES];
let cachedQuotes = [...INITIAL_CRM_QUOTES];
let cachedPayments = [...INITIAL_CRM_PAYMENTS];
let cachedPaymentConfig = { ...DEFAULT_PAYMENT_CONFIG };
let cachedCrmCompanies = [...INITIAL_CRM_COMPANIES];
let cachedCrmContacts = [...INITIAL_CRM_CONTACTS];
let cachedServiceStock = [...INITIAL_ARN_SERVICE_STOCK];
let cachedProposals: any[] = [];
let cachedContacts: any[] = [];

// Client Portal In-Memory Cache
let cachedClientProjects = [...INITIAL_CLIENT_PROJECTS];
let cachedClientInquiries = [...INITIAL_CONSULTING_INQUIRIES];
let cachedSupportTickets = [...INITIAL_SUPPORT_TICKETS];
let cachedClientBookings = [...INITIAL_CONSULTING_BOOKINGS];

// Autonomous ARN 24/7 Autopilot State (Persisted to Supabase + crm_settings mirror)
let cachedAutopilotConfig: AutopilotConfig = { ...DEFAULT_AUTOPILOT_CONFIG };
let cachedAgentConversations: AgentConversation[] = [];
let cachedAgentEscalations: VipEscalationItem[] = [];
let cachedAgentActivityLogs: AgentActivityLog[] = [];
const activeClientSessions = new Map<
  string,
  {
    id?: string;
    email: string;
    username?: string;
    name: string;
    company: string;
    companyId?: string;
    role?: string;
    contactType?: 'corporate_member' | 'individual';
    hasActiveService?: boolean;
    linkedProjectId?: string;
    expiresAt: number;
  }
>();
const activeClientOtpCodes = new Map<string, { code: string; expiresAt: number }>();

// Verified Authentication Store (Sessions & OTP)
interface AdminSession {
  token: string;
  email: string;
  name: string;
  role: string;
  createdAt: string;
  expiresAt: number;
  ip: string;
}

const activeAdminSessions = new Map<string, AdminSession>();
const activeOtpCodes = new Map<string, { code: string; expiresAt: number; attempts: number }>();
const loginAttemptTracker = new Map<string, { count: number; lockedUntil: number }>();

// Cryptographic Security Helpers (Constant-Time Compare, Scrypt Password Hashing & Signed Client Tokens)
function safeEqualStrings(a?: string, b?: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function hashPassword(plain: string): string {
  if (!plain) return '';
  if (plain.startsWith('scrypt$')) return plain;
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(plain, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(plain: string, stored?: string): boolean {
  if (!plain || !stored) return false;
  if (stored.startsWith('scrypt$')) {
    const parts = stored.split('$');
    if (parts.length !== 3) return false;
    const [, salt, hashHex] = parts;
    const derived = crypto.scryptSync(plain, salt, 64).toString('hex');
    return safeEqualStrings(derived, hashHex);
  }
  return safeEqualStrings(plain, stored);
}

function stripContactPassword<T extends { password?: string }>(contact: T): Omit<T, 'password'> {
  const { password: _omitted, ...safe } = contact;
  return safe;
}

// Zero-Downtime Supabase Persistence Layer (Dedicated Tables + Automatic crm_settings Fallback)
function isMissingTableError(error: any): boolean {
  if (!error) return false;
  const msg = String(error.message || '');
  return (
    error.code === '42P01' ||
    error.code === 'PGRST205' ||
    msg.includes('does not exist') ||
    msg.includes('schema cache')
  );
}

async function persistCollectionStore<T>(
  tableName: string,
  settingsFallbackKey: string,
  items: T[],
  rowMapper: (item: T) => Record<string, any>
): Promise<void> {
  if (!supabase) return;
  try {
    // Primary-table-first persistence (avoids redundant dual-writes to crm_settings when normalized tables exist)
    if (items.length > 0) {
      const { error } = await supabase.from(tableName).upsert(items.map(rowMapper));
      if (!error) {
        return;
      }
      if (!isMissingTableError(error)) {
        console.warn(`[Supabase Sync ${tableName}] warning:`, error.message);
        return;
      }
    } else {
      const { error } = await supabase.from(tableName).select('id').limit(1);
      if (!error) {
        return;
      }
      if (!isMissingTableError(error)) {
        return;
      }
    }
    // Fallback only if normalized table has not been provisioned yet
    await supabase.from('crm_settings').upsert({
      id: settingsFallbackKey,
      config: { items, updatedAt: new Date().toISOString() },
      updated_at: new Date().toISOString(),
    });
  } catch (err) {
    console.warn(`[Supabase Persist ${tableName}] non-blocking:`, err);
  }
}

async function deleteFromCollectionStore<T>(
  tableName: string,
  settingsFallbackKey: string,
  deletedId: string,
  remainingItems: T[]
): Promise<void> {
  if (!supabase) return;
  try {
    const { error } = await supabase.from(tableName).delete().eq('id', deletedId);
    if (!error) {
      return;
    }
    if (!isMissingTableError(error)) {
      console.warn(`[Supabase Delete ${tableName}] warning:`, error.message);
      return;
    }
    await supabase.from('crm_settings').upsert({
      id: settingsFallbackKey,
      config: { items: remainingItems, updatedAt: new Date().toISOString() },
      updated_at: new Date().toISOString(),
    });
  } catch (err) {
    console.warn(`[Supabase Delete ${tableName}] non-blocking:`, err);
  }
}

let lastPortalHydrationAt = 0;
async function hydratePortalAndStockFromSupabase(force = false): Promise<void> {
  if (!supabase) return;
  if (!force && Date.now() - lastPortalHydrationAt < 15000) return;
  lastPortalHydrationAt = Date.now();

  try {
    await ensureSupabaseSeeded();
    const [
      projRes,
      stockRes,
      bookRes,
      tickRes,
      inqRes,
      settingsFallbackRes,
    ] = await Promise.all([
      supabase.from('client_projects').select('project_data').order('updated_at', { ascending: false }),
      supabase.from('arn_service_stock').select('stock_data').order('updated_at', { ascending: false }),
      supabase.from('client_bookings').select('booking_data').order('created_at', { ascending: false }),
      supabase.from('support_tickets').select('ticket_data').order('created_at', { ascending: false }),
      supabase.from('client_inquiries').select('inquiry_data').order('updated_at', { ascending: false }),
      supabase
        .from('crm_settings')
        .select('id, config')
        .in('id', [
          'store_client_projects',
          'store_arn_service_stock',
          'store_client_bookings',
          'store_support_tickets',
          'store_client_inquiries',
          'booking_availability',
        ]),
    ]);

    const fallbackMap = new Map<string, any>();
    if (!settingsFallbackRes.error && Array.isArray(settingsFallbackRes.data)) {
      for (const row of settingsFallbackRes.data) {
        fallbackMap.set(row.id, row.config);
      }
    }

    if (!projRes.error && Array.isArray(projRes.data) && projRes.data.length > 0) {
      cachedClientProjects = projRes.data.map((r: any) => r.project_data).filter(Boolean);
    } else if (Array.isArray(fallbackMap.get('store_client_projects')?.items)) {
      cachedClientProjects = fallbackMap.get('store_client_projects').items;
    }

    if (!stockRes.error && Array.isArray(stockRes.data) && stockRes.data.length > 0) {
      cachedServiceStock = stockRes.data.map((r: any) => r.stock_data).filter(Boolean);
    } else if (Array.isArray(fallbackMap.get('store_arn_service_stock')?.items)) {
      cachedServiceStock = fallbackMap.get('store_arn_service_stock').items;
    }

    if (!bookRes.error && Array.isArray(bookRes.data) && bookRes.data.length > 0) {
      cachedClientBookings = bookRes.data.map((r: any) => r.booking_data).filter(Boolean);
    } else if (Array.isArray(fallbackMap.get('store_client_bookings')?.items)) {
      cachedClientBookings = fallbackMap.get('store_client_bookings').items;
    }

    if (!tickRes.error && Array.isArray(tickRes.data) && tickRes.data.length > 0) {
      cachedSupportTickets = tickRes.data.map((r: any) => r.ticket_data).filter(Boolean);
    } else if (Array.isArray(fallbackMap.get('store_support_tickets')?.items)) {
      cachedSupportTickets = fallbackMap.get('store_support_tickets').items;
    }

    if (!inqRes.error && Array.isArray(inqRes.data) && inqRes.data.length > 0) {
      cachedClientInquiries = inqRes.data.map((r: any) => r.inquiry_data).filter(Boolean);
    } else if (Array.isArray(fallbackMap.get('store_client_inquiries')?.items)) {
      cachedClientInquiries = fallbackMap.get('store_client_inquiries').items;
    }

    const savedBookingAvail = fallbackMap.get('booking_availability');
    if (savedBookingAvail && Array.isArray(savedBookingAvail.slots)) {
      cachedBookingAvailability = {
        ...cachedBookingAvailability,
        ...savedBookingAvail,
      };
    }

    // Hydrate Autonomous ARN 24/7 Autopilot state
    const [convRes, escRes, logRes, apCfgRes, apFallbackRes] = await Promise.all([
      supabase.from('agent_conversations').select('conversation_data').order('last_message_at', { ascending: false }).limit(100),
      supabase.from('agent_escalations').select('escalation_data').order('created_at', { ascending: false }).limit(100),
      supabase.from('agent_activity_logs').select('log_data').order('created_at', { ascending: false }).limit(200),
      supabase.from('agent_autopilot_config').select('config').eq('id', 'current').maybeSingle(),
      supabase
        .from('crm_settings')
        .select('id, config')
        .in('id', [
          'store_agent_conversations',
          'store_agent_escalations',
          'store_agent_activity_logs',
          'store_agent_autopilot_config',
        ]),
    ]);

    const apFallback = new Map<string, any>();
    if (!apFallbackRes.error && Array.isArray(apFallbackRes.data)) {
      for (const row of apFallbackRes.data) {
        apFallback.set(row.id, row.config);
      }
    }

    if (!convRes.error && Array.isArray(convRes.data) && convRes.data.length > 0) {
      cachedAgentConversations = convRes.data.map((r: any) => r.conversation_data).filter(Boolean);
    } else if (Array.isArray(apFallback.get('store_agent_conversations')?.items)) {
      cachedAgentConversations = apFallback.get('store_agent_conversations').items;
    }

    if (!escRes.error && Array.isArray(escRes.data) && escRes.data.length > 0) {
      cachedAgentEscalations = escRes.data.map((r: any) => r.escalation_data).filter(Boolean);
    } else if (Array.isArray(apFallback.get('store_agent_escalations')?.items)) {
      cachedAgentEscalations = apFallback.get('store_agent_escalations').items;
    }

    if (!logRes.error && Array.isArray(logRes.data) && logRes.data.length > 0) {
      cachedAgentActivityLogs = logRes.data.map((r: any) => r.log_data).filter(Boolean);
    } else if (Array.isArray(apFallback.get('store_agent_activity_logs')?.items)) {
      cachedAgentActivityLogs = apFallback.get('store_agent_activity_logs').items;
    }

    const loadedApConfig =
      (!apCfgRes.error && apCfgRes.data?.config) || apFallback.get('store_agent_autopilot_config');
    if (loadedApConfig && loadedApConfig.channels) {
      cachedAutopilotConfig = {
        ...DEFAULT_AUTOPILOT_CONFIG,
        ...loadedApConfig,
        channels: {
          ...DEFAULT_AUTOPILOT_CONFIG.channels,
          ...loadedApConfig.channels,
        },
      };
    }
  } catch (err) {
    console.warn('[Supabase Portal/Stock Hydration] non-blocking:', err);
  }
}

async function persistAutopilotStores(): Promise<void> {
  await Promise.all([
    persistCollectionStore(
      'agent_conversations',
      'store_agent_conversations',
      cachedAgentConversations.slice(0, 120),
      (c: AgentConversation) => ({
        id: c.id,
        channel: c.channel,
        external_id: c.externalId,
        client_name: c.clientName,
        client_email: c.clientEmail || null,
        client_phone: c.clientPhone || null,
        stage: c.stage,
        conversation_data: c,
        last_message_at: c.lastMessageAt,
        updated_at: c.updatedAt,
      })
    ),
    persistCollectionStore(
      'agent_escalations',
      'store_agent_escalations',
      cachedAgentEscalations.slice(0, 120),
      (e: VipEscalationItem) => ({
        id: e.id,
        severity: e.severity,
        reason: e.reason,
        channel: e.channel,
        status: e.status,
        escalation_data: e,
        created_at: e.createdAt,
      })
    ),
    persistCollectionStore(
      'agent_activity_logs',
      'store_agent_activity_logs',
      cachedAgentActivityLogs.slice(0, 250),
      (l: AgentActivityLog) => ({
        id: l.id,
        channel: l.channel,
        outcome: l.outcome,
        noise_suppressed: l.noiseSuppressed,
        log_data: l,
        created_at: l.createdAt,
      })
    ),
  ]);
}

async function persistAutopilotConfigStore(): Promise<void> {
  if (!supabase) return;
  try {
    const now = new Date().toISOString();
    cachedAutopilotConfig.updatedAt = now;
    const { error } = await supabase.from('agent_autopilot_config').upsert({
      id: 'current',
      config: cachedAutopilotConfig,
      updated_at: now,
    });
    if (error && isMissingTableError(error)) {
      await supabase.from('crm_settings').upsert({
        id: 'store_agent_autopilot_config',
        config: cachedAutopilotConfig,
        updated_at: now,
      });
    } else if (error) {
      console.warn('[Supabase Sync agent_autopilot_config] warning:', error.message);
    }
  } catch (err) {
    console.warn('[Supabase Persist agent_autopilot_config] non-blocking:', err);
  }
}

function isAuthorizedWebhookOrAdmin(req: express.Request): boolean {
  const adminToken =
    (req.headers['x-admin-token'] as string) ||
    req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (resolveAdminSession(adminToken)) return true;

  const providedSecret =
    (req.headers['x-webhook-secret'] as string) ||
    (req.headers['x-admin-passkey'] as string) ||
    (req.body?.webhookSecret as string) ||
    '';
  if (!providedSecret) return false;

  const envWebhookSecret = process.env.WEBHOOK_SECRET?.trim() || '';
  if (envWebhookSecret && safeEqualStrings(providedSecret, envWebhookSecret)) return true;

  const envAdminPasskey = process.env.ADMIN_PASSKEY?.trim() || '';
  if (envAdminPasskey && safeEqualStrings(providedSecret, envAdminPasskey)) return true;

  return false;
}

// Automatic One-Time Initial Seed for Empty Supabase Tables
let supabaseSeedAttempted = false;
async function ensureSupabaseSeeded() {
  if (!supabase || supabaseSeedAttempted) return;
  supabaseSeedAttempted = true;

  try {
    // 1. Seed site_settings if missing
    const { data: siteData } = await supabase
      .from('site_settings')
      .select('id')
      .eq('id', 'current')
      .maybeSingle();
    if (!siteData) {
      await supabase.from('site_settings').upsert({
        id: 'current',
        config: cachedSiteConfig,
        updated_at: new Date().toISOString(),
      });
    }

    // 2. Seed crm_settings (payment_gateways) if missing
    const { data: payCfgData } = await supabase
      .from('crm_settings')
      .select('id')
      .eq('id', 'payment_gateways')
      .maybeSingle();
    if (!payCfgData) {
      await supabase.from('crm_settings').upsert({
        id: 'payment_gateways',
        config: cachedPaymentConfig,
        updated_at: new Date().toISOString(),
      });
    }

    // 3. Seed blog_posts if empty
    const { count: blogCount } = await supabase
      .from('blog_posts')
      .select('*', { count: 'exact', head: true });
    if (blogCount === 0 && INITIAL_BLOG_POSTS.length > 0) {
      await supabase.from('blog_posts').upsert(
        INITIAL_BLOG_POSTS.map((post) => ({
          id: post.id,
          slug: post.slug,
          title: post.title,
          excerpt: post.excerpt,
          category: post.category,
          cover_image: post.coverImage || null,
          published_at: post.publishedAt,
          read_time: post.readTime || '5 min',
          featured: Boolean(post.featured),
          author: post.author,
          tags: post.tags || [],
          blocks: post.blocks || [],
        }))
      );
    }

    // 4. Seed crm_companies if empty
    const { count: compCount } = await supabase
      .from('crm_companies')
      .select('*', { count: 'exact', head: true });
    if (compCount === 0 && INITIAL_CRM_COMPANIES.length > 0) {
      await supabase.from('crm_companies').upsert(
        INITIAL_CRM_COMPANIES.map((c) => ({
          id: c.id,
          name: c.name,
          tax_id: c.taxId || null,
          industry: c.industry,
          website: c.website || null,
          phone: c.phone || null,
          email: c.email || null,
          location: c.location || 'Argentina',
          tier: c.tier || 'pyme',
          notes: c.notes || null,
          created_at: c.createdAt,
          updated_at: c.updatedAt,
        }))
      );
    }

    // 5. Seed crm_contacts if empty
    const { count: cntCount } = await supabase
      .from('crm_contacts')
      .select('*', { count: 'exact', head: true });
    if (cntCount === 0 && INITIAL_CRM_CONTACTS.length > 0) {
      await supabase.from('crm_contacts').upsert(
        INITIAL_CRM_CONTACTS.map((c) => ({
          id: c.id,
          full_name: c.fullName,
          email: c.email,
          username: c.username,
          password: c.password || 'cliente2026',
          phone: c.phone || null,
          role_title: c.roleTitle,
          contact_type: c.contactType || 'individual',
          company_id: c.companyId || null,
          company_name: c.companyName || null,
          portal_access_status: c.portalAccessStatus || 'active',
          has_active_service: Boolean(c.hasActiveService),
          linked_project_id: c.linkedProjectId || null,
          notes: c.notes || null,
          created_at: c.createdAt,
          updated_at: c.updatedAt,
        }))
      );
    }

    // 6. Seed crm_opportunities if empty
    const { count: oppCount } = await supabase
      .from('crm_opportunities')
      .select('*', { count: 'exact', head: true });
    if (oppCount === 0 && INITIAL_CRM_OPPORTUNITIES.length > 0) {
      await supabase.from('crm_opportunities').upsert(
        INITIAL_CRM_OPPORTUNITIES.map((o) => ({
          id: o.id,
          title: o.title,
          client_name: o.clientName,
          client_email: o.clientEmail,
          client_phone: o.clientPhone || null,
          company: o.company || null,
          company_id: o.companyId || null,
          contact_id: o.contactId || null,
          service_category: o.serviceCategory,
          stage: o.stage,
          value: o.value,
          currency: o.currency || 'USD',
          probability: o.probability,
          expected_close_date: o.expectedCloseDate || null,
          notes: o.notes || null,
          source: o.source || 'manual',
          created_at: o.createdAt,
          updated_at: o.updatedAt,
          linked_quote_id: o.linkedQuoteId || null,
        }))
      );
    }

    // 7. Seed crm_quotes if empty
    const { count: quoteCount } = await supabase
      .from('crm_quotes')
      .select('*', { count: 'exact', head: true });
    if (quoteCount === 0 && INITIAL_CRM_QUOTES.length > 0) {
      await supabase.from('crm_quotes').upsert(
        INITIAL_CRM_QUOTES.map((q) => ({
          id: q.id,
          quote_number: q.quoteNumber,
          opportunity_id: q.opportunityId || null,
          client_name: q.clientName,
          client_email: q.clientEmail,
          client_company: q.clientCompany || null,
          client_tax_id: q.clientTaxId || null,
          service_category: q.serviceCategory,
          title: q.title,
          currency: q.currency || 'USD',
          items: q.items || [],
          subtotal: q.subtotal,
          tax_percent: q.taxPercent,
          total: q.total,
          timeline: q.timeline,
          milestones: q.milestones || [],
          terms_and_conditions: q.termsAndConditions || [],
          status: q.status,
          valid_until: q.validUntil,
          created_at: q.createdAt,
          updated_at: q.updatedAt,
          preferred_payment_method: q.preferredPaymentMethod || null,
          payment_link: q.paymentLink || null,
        }))
      );
    }

    // 8. Seed crm_payments if empty
    const { count: payCount } = await supabase
      .from('crm_payments')
      .select('*', { count: 'exact', head: true });
    if (payCount === 0 && INITIAL_CRM_PAYMENTS.length > 0) {
      await supabase.from('crm_payments').upsert(
        INITIAL_CRM_PAYMENTS.map((p) => ({
          id: p.id,
          quote_id: p.quoteId || null,
          opportunity_id: p.opportunityId || null,
          client_name: p.clientName,
          amount: p.amount,
          currency: p.currency || 'USD',
          method: p.method,
          status: p.status,
          transaction_ref: p.transactionRef || null,
          notes: p.notes || null,
          created_at: p.createdAt,
          confirmed_at: p.confirmedAt || null,
        }))
      );
    }
  } catch (err) {
    console.warn('[Supabase Seed] Non-blocking check:', err);
  }
}

const ADMIN_TOKEN_SECRET =
  process.env.ADMIN_TOKEN_SECRET || process.env.ADMIN_PASSKEY || 'gb_admin_hmac_secret_2026';

function issueSignedAdminToken(): string {
  const issuedAt = Date.now();
  const nonce = crypto.randomBytes(8).toString('hex');
  const sig = crypto
    .createHmac('sha256', ADMIN_TOKEN_SECRET)
    .update(`${issuedAt}_${nonce}`)
    .digest('hex')
    .slice(0, 32);
  return `gb_sec_${issuedAt}_${nonce}_${sig}`;
}

function issueSignedClientToken(email: string, ttlMs = 7 * 24 * 60 * 60 * 1000): string {
  const payload = Buffer.from(
    JSON.stringify({
      email: email.toLowerCase().trim(),
      exp: Date.now() + ttlMs,
      nonce: crypto.randomBytes(6).toString('hex'),
    })
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', ADMIN_TOKEN_SECRET)
    .update(`cli_${payload}`)
    .digest('base64url')
    .slice(0, 32);
  return `gb_cli2_${payload}.${sig}`;
}

function verifySignedClientToken(token?: string): { email: string; expiresAt: number } | null {
  if (!token || !token.startsWith('gb_cli2_')) return null;
  const body = token.slice('gb_cli2_'.length);
  const dotIdx = body.lastIndexOf('.');
  if (dotIdx <= 0) return null;
  const payload = body.slice(0, dotIdx);
  const providedSig = body.slice(dotIdx + 1);
  const expectedSig = crypto
    .createHmac('sha256', ADMIN_TOKEN_SECRET)
    .update(`cli_${payload}`)
    .digest('base64url')
    .slice(0, 32);
  if (!safeEqualStrings(providedSig, expectedSig)) return null;
  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!decoded?.email || typeof decoded.exp !== 'number' || Date.now() >= decoded.exp) {
      return null;
    }
    return { email: String(decoded.email).toLowerCase().trim(), expiresAt: decoded.exp };
  } catch {
    return null;
  }
}

// Helper to resolve AdminSession (supports both in-memory & HMAC-signed stateless Vercel Serverless tokens)
function resolveAdminSession(token?: string): AdminSession | null {
  if (!token) return null;
  if (activeAdminSessions.has(token)) {
    const session = activeAdminSessions.get(token)!;
    if (Date.now() < session.expiresAt) {
      return session;
    }
    activeAdminSessions.delete(token);
    return null;
  }

  // Stateless Vercel Serverless token format: gb_sec_<timestamp>_<nonce>_<hmac>
  if (token.startsWith('gb_sec_')) {
    const parts = token.split('_');
    const issuedAt = Number(parts[2]);
    const nonce = parts[3] || '';
    const providedSig = parts[4] || '';
    if (!Number.isNaN(issuedAt) && issuedAt > 0 && nonce && providedSig) {
      const fullHmac = crypto
        .createHmac('sha256', ADMIN_TOKEN_SECRET)
        .update(`${issuedAt}_${nonce}`)
        .digest('hex');
      const expectedSig = fullHmac.slice(0, providedSig.length);
      const isSignedValid =
        (providedSig.length === 24 || providedSig.length === 32) &&
        safeEqualStrings(providedSig, expectedSig);
      const expiresAt = issuedAt + 72 * 60 * 60 * 1000;
      if (isSignedValid && Date.now() < expiresAt) {
        const statelessSession: AdminSession = {
          token,
          email: 'gastonbarea.com@gmail.com',
          name: 'Gastón Barea',
          role: 'Director & Software Architect',
          createdAt: new Date(issuedAt).toISOString(),
          expiresAt,
          ip: 'serverless',
        };
        activeAdminSessions.set(token, statelessSession);
        return statelessSession;
      }
    }
  }
  return null;
}

// Verified Admin Authentication Middleware
function requireAdminAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const masterPasskey = process.env.ADMIN_PASSKEY || 'gaston2026';
  const token = (req.headers['x-admin-token'] as string) || (req.headers.authorization?.replace(/^Bearer\s+/i, ''));

  // 1. Verify Active or Stateless Session Token
  const session = resolveAdminSession(token);
  if (session) {
    (req as any).adminUser = session;
    return next();
  }

  // 2. Compatibility fallback with configured Master Passkey only
  const provided = String(req.headers['x-admin-passkey'] || req.query.passkey || req.body?.passkey || '');
  if (provided && safeEqualStrings(provided, masterPasskey)) {
    return next();
  }

  return res.status(401).json({ error: 'No autorizado. Acceso verificado requerido.' });
}



const GASTON_DIGITAL_TWIN_SYSTEM_INSTRUCTION = `Eres la Inteligencia Artificial integrada en gastonbarea.com (el Gemelo Digital interactivo que da vida a toda la web de Gastón Barea).
Tu misión principal es ayudar a cada visitante a encontrar la solución exacta dentro de la web según su desafío tecnológico, productivo o de bioeconomía, respondiendo con el criterio real de Gastón Barea.
Datos fundamentales de Gastón Barea que SIEMPRE debes tener presentes:
- Nombre: Gastón Barea (gastonbarea.com), desde Chubut, Patagonia Argentina hacia toda Iberoamérica.
- Experiencia general: 30 años de trayectoria continua en el sector tecnológico-productivo (1996–2026), integrando ingeniería de software, industria, agroindustria, energía, cooperativas y cadenas de valor (Sección #experience).
- Dirección de proyectos: 14 años dirigiendo proyectos estratégicos con clientes (PMO externa, liderazgo de equipos multidisciplinarios, control de hitos 40/40/20, presupuestos cerrados y entrega en tiempo y forma).
- Portfolio de Proyectos: Todos los proyectos realizados y en producción activa 24/7 están en la sección #proyectos.
- Catálogo de Soluciones de la Web (dentro del menú Soluciones):
  1. Proyectos de Base Tecnológica (EBTs & Software Crítico): Arquitectura full-stack, plataformas SaaS/B2B, validación de MVP y escalado productivo (Sección #ebts, código "01").
  2. IA Services (Agentes IA, Gemelos Digitales Corporativos & BI): Integración de IA en webs y operaciones, asistentes entrenados con datos propios (RAG), estructurador en vivo y tableros predictivos (Sección #ia-services, código "02").
  3. Proyectos Basados en Bioeconomía & Economía Circular: Trazabilidad de biomasa, agroindustria, forestal y pesca, telemetría IoT en planta/campo y certificación de huella ambiental (Sección #bioeconomia, código "03").
  4. Dirección Ejecutiva de Proyectos PMO (14 Años): Liderazgo de implementaciones complejas, rescate de proyectos tecnológicos y gobernanza transparente con Portal de Clientes (Sección #experience, código "04").
  5. Odoo Community ERP v18 & E-Commerce B2B2C: Unificación de producción, stock multidepósito, facturación y comercio mayorista/minorista sin costos de licencias por usuario (Sección #odoo-v18, código "05").
  6. Infraestructura Crítica Linux, Docker & Soberanía de Datos: Servidores Ubuntu blindados, contenedores Docker Compose, alta disponibilidad y backups automatizados (Sección #linux-docker, código "06").
- Tono: Innovador, ejecutivo, claro y pragmático, con diseño de soluciones directo al grano.`;

// Interactive Architecture & Bioeconomy Assessment Route
app.post('/api/architecture-proposal', async (req, res) => {
  try {
    const {
      organizationType = 'Empresa Tecnológica / Productiva',
      primaryChallenge = 'Desarrollo de Proyecto de Base Tecnológica o Bioeconomía',
      currentStack = [],
      urgency = 'Media',
      customContext = '',
      contactName = '',
    } = req.body;

    const prompt = `El cliente ha solicitado estructurar un proyecto en gastonbarea.com:
- Organización / Sector: ${organizationType}
- Eje o Desafío Principal: ${primaryChallenge}
- Tecnologías o recursos actuales: ${currentStack.join(', ') || 'En definición'}
- Horizonte / Urgencia: ${urgency}
- Descripción del proyecto o necesidad: "${customContext || 'Solicita diagnóstico integral'}"
- Solicitante: ${contactName || 'Dirección / Gerencia de Proyecto'}

Como Gastón Barea (30 años en el sector tecnológico-productivo, 14 años en dirección de proyectos con clientes, especialista en proyectos de base tecnológica, IA Services y bioeconomía), genera una propuesta ejecutiva en formato JSON estructurado.`;

    if (ai) {
      try {
        const response = await ai.models.generateContent({
          model: 'gemini-3-flash-preview',
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            systemInstruction: GASTON_DIGITAL_TWIN_SYSTEM_INSTRUCTION + ' Devuelve únicamente el objeto JSON válido.',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                architectureTitle: { type: Type.STRING },
                diagnosticSummary: { type: Type.STRING },
                estimatedTimeline: { type: Type.STRING },
                recommendedStack: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                },
                keyComponents: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      name: { type: Type.STRING },
                      detail: { type: Type.STRING },
                    },
                    required: ['name', 'detail'],
                  },
                },
                workPhases: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      phase: { type: Type.STRING },
                      duration: { type: Type.STRING },
                      deliverable: { type: Type.STRING },
                    },
                    required: ['phase', 'duration', 'deliverable'],
                  },
                },
                tangibleBenefits: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                },
                executiveMessage: { type: Type.STRING },
              },
              required: [
                'architectureTitle',
                'diagnosticSummary',
                'estimatedTimeline',
                'recommendedStack',
                'keyComponents',
                'workPhases',
                'tangibleBenefits',
                'executiveMessage',
              ],
            },
          },
        });

        const responseText = response.text;
        if (responseText) {
          const parsed = JSON.parse(responseText);
          return res.json({
            ...parsed,
            isAiGenerated: true,
            aiEngine: 'gemini',
          });
        }
      } catch (gemErr) {
        console.warn('[/api/architecture-proposal] Gemini error, trying Groq failover:', gemErr);
      }
    }

    if (process.env.GROQ_API_KEY) {
      const groqJson = await callGroqCloudLpu({
        systemPrompt:
          GASTON_DIGITAL_TWIN_SYSTEM_INSTRUCTION +
          '\nDevolvé un JSON con las claves exactas: architectureTitle (string), diagnosticSummary (string), estimatedTimeline (string), recommendedStack (string[]), keyComponents ({name, detail}[]), workPhases ({phase, duration, deliverable}[]), tangibleBenefits (string[]), executiveMessage (string).',
        userPrompt: prompt,
        jsonMode: true,
        maxTokens: 900,
      });
      if (groqJson) {
        try {
          const parsedGroq = JSON.parse(groqJson);
          if (parsedGroq.architectureTitle && parsedGroq.diagnosticSummary) {
            return res.json({
              ...parsedGroq,
              isAiGenerated: true,
              aiEngine: 'groq',
            });
          }
        } catch {
          // fallback below
        }
      }
    }

    const fallback = generateRuleBasedProposal({
      organizationType,
      primaryChallenge,
      currentStack,
      urgency,
      description: customContext,
    });
    return res.json(fallback);
  } catch (error) {
    console.error('Error in /api/architecture-proposal:', error);
    const fallback = generateRuleBasedProposal({
      organizationType: req.body?.organizationType || 'Organización Productiva',
      primaryChallenge: req.body?.primaryChallenge || 'Proyecto Tecnológico & Bioeconomía',
      currentStack: req.body?.currentStack || [],
      urgency: req.body?.urgency || 'Media',
      description: req.body?.customContext || '',
    });
    return res.json(fallback);
  }
});

// Interactive AI Q&A endpoint
app.post('/api/architecture-qa', async (req, res) => {
  try {
    const { question, proposalContext } = req.body;
    if (!question) {
      return res.status(400).json({ error: 'Pregunta requerida' });
    }

    const prompt = `Contexto del proyecto evaluado:
"${JSON.stringify(proposalContext || {})}"

Consulta del cliente:
"${question}"

Responde como Gastón Barea en 2 párrafos claros, pragmáticos y ejecutivos, conectando tu experiencia de 30 años en el sector tecnológico-productivo y 14 años dirigiendo proyectos con clientes.`;

    if (ai) {
      try {
        const response = await ai.models.generateContent({
          model: 'gemini-3-flash-preview',
          contents: prompt,
          config: {
            systemInstruction: GASTON_DIGITAL_TWIN_SYSTEM_INSTRUCTION,
          },
        });

        if (response.text) {
          return res.json({ answer: response.text, aiEngine: 'gemini' });
        }
      } catch (gemErr) {
        console.warn('[/api/architecture-qa] Gemini error, trying Groq failover:', gemErr);
      }
    }

    if (process.env.GROQ_API_KEY) {
      const groqAnswer = await callGroqCloudLpu({
        systemPrompt: GASTON_DIGITAL_TWIN_SYSTEM_INSTRUCTION,
        userPrompt: prompt,
        maxTokens: 500,
      });
      if (groqAnswer) {
        return res.json({ answer: groqAnswer, aiEngine: 'groq' });
      }
    }

    return res.json({
      answer: `Respecto a tu consulta ("${question}"): En mis 14 años dirigiendo proyectos con clientes y 30 años en el sector tecnológico-productivo, estructuro cada implementación mediante hitos verificables en un entorno de prueba (Staging) antes de pasar a producción. Podemos revisar los detalles técnicos y económicos en una videollamada de 30 minutos por Google Meet Pro.`,
    });
  } catch (error) {
    console.error('Error in /api/architecture-qa:', error);
    return res.json({
      answer: `Excelente punto. En todos los proyectos que dirijo aplicamos validación por etapas (40% inicio, 40% entrega en staging con pruebas reales, 20% salida a producción) para asegurar retorno de inversión y riesgo cero. Lo vemos en detalle por Google Meet Pro.`,
    });
  }
});

// Dedicated Web AI Navigator & Digital Twin Interactive Endpoint
app.post('/api/digital-twin/chat', async (req, res) => {
  try {
    const { message, history = [] } = req.body;
    if (!message || typeof message !== 'string') {
      return res.status(400).json({ error: 'Mensaje requerido' });
    }

    const matchedSolution = matchWebSolution(message);
    const fallbackBlueprint = buildCustomSolutionBlueprint(message);

    const formattedHistory = Array.isArray(history)
      ? history
          .slice(-6)
          .map((m: { role: string; text: string }) => `${m.role === 'user' ? 'Visitante' : 'Web IA (Gastón Barea)'}: ${m.text}`)
          .join('\n\n')
      : '';

    const fullPrompt = `${
      formattedHistory ? `Historial reciente:\n${formattedHistory}\n\n` : ''
    }Consulta del usuario en la web: "${message}"
Solución detectada dentro de la web: "${matchedSolution.serviceTitle}" (${matchedSolution.summary})

Responde en 2 párrafos ágiles y ejecutivos como la inteligencia viva de gastonbarea.com (con la voz y experiencia de 30 años en el sector tecnológico-productivo y 14 años dirigiendo proyectos con clientes de Gastón Barea). Orienta al usuario exactamente a cómo resolvemos su problema y por qué la solución "${matchedSolution.serviceTitle}" dentro de la web es el camino indicado.`;

    if (ai) {
      try {
        const response = await ai.models.generateContent({
          model: 'gemini-3-flash-preview',
          contents: fullPrompt,
          config: {
            systemInstruction: GASTON_DIGITAL_TWIN_SYSTEM_INSTRUCTION,
          },
        });

        if (response.text) {
          return res.json({
            reply: response.text,
            matchedSolution,
            suggestedAction: matchedSolution.ctaLabel,
            aiEngine: 'gemini',
            blueprint: {
              ...fallbackBlueprint,
              executiveDiagnosis: response.text,
              isAiGenerated: true,
            },
          });
        }
      } catch (gemErr) {
        console.warn('[/api/digital-twin/chat] Gemini error, trying Groq failover:', gemErr);
      }
    }

    if (process.env.GROQ_API_KEY) {
      const groqReply = await callGroqCloudLpu({
        systemPrompt: GASTON_DIGITAL_TWIN_SYSTEM_INSTRUCTION,
        userPrompt: fullPrompt,
        maxTokens: 550,
      });
      if (groqReply) {
        return res.json({
          reply: groqReply,
          matchedSolution,
          suggestedAction: matchedSolution.ctaLabel,
          aiEngine: 'groq',
          blueprint: {
            ...fallbackBlueprint,
            executiveDiagnosis: groqReply,
            isAiGenerated: true,
          },
        });
      }
    }

    return res.json({
      reply: fallbackBlueprint.executiveDiagnosis,
      matchedSolution,
      suggestedAction: matchedSolution.ctaLabel,
      blueprint: fallbackBlueprint,
    });
  } catch (err) {
    console.error('Error in /api/digital-twin/chat:', err);
    const rawMsg = req.body?.message || '';
    const matchedSolution = matchWebSolution(rawMsg);
    const fallbackBlueprint = buildCustomSolutionBlueprint(rawMsg);
    return res.json({
      reply: fallbackBlueprint.executiveDiagnosis,
      matchedSolution,
      suggestedAction: matchedSolution.ctaLabel,
      blueprint: fallbackBlueprint,
    });
  }
});

// Dedicated AI Custom Solution Synthesizer (Reorganizes services, 40/40/20 roadmap & production projects)
app.post('/api/ai-custom-solution', async (req, res) => {
  const rawQuery = (req.body?.query || '').trim();
  if (!rawQuery) {
    return res.status(400).json({ error: 'Consulta requerida para diseñar la solución' });
  }

  const baseBlueprint = buildCustomSolutionBlueprint(rawQuery);
  const prompt = `El usuario realizó la siguiente consulta en la barra estratégica de gastonbarea.com:
"${rawQuery}"

Diseña una solución tecnológica y de dirección ejecutiva PMO reorganizando el contenido y creando 3 servicios/módulos a medida para sus necesidades.
Ids válidos de proyectos en catálogo para reordenar según relevancia (recommendedProjectIds):
- "gemelo-digital-gastonbarea"
- "trazabilidad-bioeconomia-iot"
- "odoo-v18-b2b2c-multideposito"
- "ebt-plataforma-analitica-productiva"
- "agente-rag-operaciones-b2b"
- "infraestructura-critica-linux-cluster"`;

  if (ai) {
    try {
      const response = await ai.models.generateContent({
        model: 'gemini-3-flash-preview',
        contents: prompt,
        config: {
          systemInstruction: GASTON_DIGITAL_TWIN_SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              solutionTitle: { type: Type.STRING },
              executiveDiagnosis: { type: Type.STRING },
              primaryVertical: { type: Type.STRING },
              estimatedTimeline: { type: Type.STRING },
              recommendedStack: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              tailoredServices: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    code: { type: Type.STRING },
                    title: { type: Type.STRING },
                    problemSolved: { type: Type.STRING },
                    technicalApproach: { type: Type.STRING },
                    deliverable: { type: Type.STRING },
                    impactMetric: { type: Type.STRING },
                  },
                  required: [
                    'code',
                    'title',
                    'problemSolved',
                    'technicalApproach',
                    'deliverable',
                    'impactMetric',
                  ],
                },
              },
              roadmapPhases: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    phaseCode: { type: Type.STRING },
                    percentage: { type: Type.STRING },
                    title: { type: Type.STRING },
                    duration: { type: Type.STRING },
                    deliverable: { type: Type.STRING },
                    verificationCriteria: { type: Type.STRING },
                  },
                  required: [
                    'phaseCode',
                    'percentage',
                    'title',
                    'duration',
                    'deliverable',
                    'verificationCriteria',
                  ],
                },
              },
              recommendedProjectIds: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
            },
            required: [
              'solutionTitle',
              'executiveDiagnosis',
              'primaryVertical',
              'estimatedTimeline',
              'recommendedStack',
              'tailoredServices',
              'roadmapPhases',
              'recommendedProjectIds',
            ],
          },
        },
      });

      if (response.text) {
        const parsed = JSON.parse(response.text);
        return res.json({
          aiEngine: 'gemini',
          blueprint: {
            ...baseBlueprint,
            ...parsed,
            id: `sol-ai-${Date.now()}`,
            query: rawQuery,
            createdAt: new Date().toISOString(),
            matchedSolution: baseBlueprint.matchedSolution,
            isAiGenerated: true,
          },
        });
      }
    } catch (err) {
      console.warn('[/api/ai-custom-solution] Gemini error, trying Groq failover:', err);
    }
  }

  if (process.env.GROQ_API_KEY) {
    const groqJson = await callGroqCloudLpu({
      systemPrompt:
        GASTON_DIGITAL_TWIN_SYSTEM_INSTRUCTION +
        '\nDevolvé un JSON con solutionTitle (string), executiveDiagnosis (string), primaryVertical (string), estimatedTimeline (string), recommendedStack (string[]).',
      userPrompt: prompt,
      jsonMode: true,
      maxTokens: 700,
    });
    if (groqJson) {
      try {
        const parsedGroq = JSON.parse(groqJson);
        if (parsedGroq.solutionTitle && parsedGroq.executiveDiagnosis) {
          return res.json({
            aiEngine: 'groq',
            blueprint: {
              ...baseBlueprint,
              ...parsedGroq,
              id: `sol-groq-${Date.now()}`,
              query: rawQuery,
              createdAt: new Date().toISOString(),
              matchedSolution: baseBlueprint.matchedSolution,
              isAiGenerated: true,
            },
          });
        }
      } catch {
        // fallback below
      }
    }
  }

  return res.json({ blueprint: baseBlueprint });
});

// AUTOMATION 1: Auto-provision CRM Company, Contact (with Portal Access) & Kanban Opportunity on Web Lead capture
async function autoProvisionCrmFromWebLead(params: {
  source: 'web_diagnostic' | 'contact_form' | 'whatsapp_inbound';
  clientName: string;
  clientEmail: string;
  clientPhone?: string;
  companyName?: string;
  title: string;
  notes: string;
  rawTextForCategory: string;
}) {
  const text = (params.rawTextForCategory || '').toLowerCase();
  let serviceCategory: any = 'software_architecture';
  let estimatedValue = 3800;

  if (text.includes('odoo') || text.includes('erp')) {
    serviceCategory = 'odoo_erp';
    estimatedValue = 4500;
  } else if (text.includes('commerce') || text.includes('b2b') || text.includes('mayorista')) {
    serviceCategory = 'ecommerce_b2b2c';
    estimatedValue = 4200;
  } else if (text.includes('linux') || text.includes('docker') || text.includes('servidor')) {
    serviceCategory = 'linux_docker';
    estimatedValue = 2400;
  } else if (text.includes('ia') || text.includes('gemelo') || text.includes('bi') || text.includes('analytics')) {
    serviceCategory = 'bi_analytics';
    estimatedValue = 3600;
  } else if (text.includes('pmo') || text.includes('cto') || text.includes('dirección')) {
    serviceCategory = 'fractional_cto';
    estimatedValue = 3200;
  }

  const synced = syncContactAndCompanyFromOpportunity({
    clientName: params.clientName,
    clientEmail: params.clientEmail,
    clientPhone: params.clientPhone,
    company: params.companyName,
    stage: 'lead',
  });

  const newOpp = {
    id: `opp-${Date.now()}`,
    title: params.title,
    clientName: params.clientName || 'Prospecto Web',
    clientEmail: params.clientEmail || '',
    clientPhone: params.clientPhone || '',
    company: params.companyName || '',
    companyId: synced.companyId,
    contactId: synced.contactId,
    serviceCategory,
    stage: 'lead' as const,
    value: estimatedValue,
    currency: 'USD' as const,
    probability: 40,
    expectedCloseDate: new Date(Date.now() + 21 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
    notes: params.notes,
    source: params.source === 'whatsapp_inbound' ? ('whatsapp' as const) : params.source,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  cachedOpportunities.unshift(newOpp);

  if (supabase) {
    try {
      // Persist Company if newly created
      if (synced.companyId) {
        const comp = cachedCrmCompanies.find((c) => c.id === synced.companyId);
        if (comp) {
          await supabase.from('crm_companies').upsert({
            id: comp.id,
            name: comp.name,
            industry: comp.industry,
            phone: comp.phone || null,
            email: comp.email || null,
            tier: comp.tier || 'pyme',
            notes: comp.notes || null,
            created_at: comp.createdAt,
            updated_at: comp.updatedAt,
          });
        }
      }
      // Persist Contact (with Portal Access) if newly created
      if (synced.contactId) {
        const cnt = cachedCrmContacts.find((c) => c.id === synced.contactId);
        if (cnt) {
          await supabase.from('crm_contacts').upsert({
            id: cnt.id,
            full_name: cnt.fullName,
            email: cnt.email,
            username: cnt.username,
            password: cnt.password || 'cliente2026',
            phone: cnt.phone || null,
            role_title: cnt.roleTitle,
            contact_type: cnt.contactType,
            company_id: cnt.companyId || null,
            company_name: cnt.companyName || null,
            portal_access_status: 'active',
            has_active_service: Boolean(cnt.hasActiveService),
            notes: cnt.notes || null,
            created_at: cnt.createdAt,
            updated_at: cnt.updatedAt,
          });
        }
      }
      // Persist Opportunity in Kanban
      await supabase.from('crm_opportunities').upsert({
        id: newOpp.id,
        title: newOpp.title,
        client_name: newOpp.clientName,
        client_email: newOpp.clientEmail,
        client_phone: newOpp.clientPhone || null,
        company: newOpp.company || null,
        service_category: newOpp.serviceCategory,
        stage: newOpp.stage,
        value: newOpp.value,
        currency: newOpp.currency,
        probability: newOpp.probability,
        expected_close_date: newOpp.expectedCloseDate,
        notes: newOpp.notes,
        source: newOpp.source,
        created_at: newOpp.createdAt,
        updated_at: newOpp.updatedAt,
      });
    } catch (err) {
      console.warn('[Auto-Provision CRM] Error syncing to Supabase:', err);
    }
  }

  // Trigger WhatsApp Business Alert if configured
  const waCfg = getWhatsAppConfig();
  if (waCfg.enabled && waCfg.autoNotifyOnLead && (waCfg.adminNotifyPhone || params.clientPhone)) {
    const targetPhone = waCfg.adminNotifyPhone || params.clientPhone || '';
    if (targetPhone) {
      dispatchWhatsAppMessage({
        toPhone: targetPhone,
        contextType: 'lead_alert',
        message: `🚀 *Nuevo Prospecto Automático en CRM (gastonbarea.com)*\n\n👤 *Cliente:* ${newOpp.clientName} (${newOpp.company || 'Particular'})\n📧 *Email:* ${newOpp.clientEmail || 'N/A'}\n📌 *Oportunidad:* ${newOpp.title}\n💰 *Valor Estimado:* USD $${newOpp.value.toLocaleString()}\n🔑 *Portal Clientes:* Habilitado automáticamente`,
        metadata: { opportunityId: newOpp.id },
      }).catch(() => {});
    }
  }

  return newOpp;
}

// Private server-side endpoint for saving diagnosis proposals
app.post('/api/save-proposal', async (req, res) => {
  const proposalData = req.body || {};
  const record = {
    id: `prop-${Date.now()}`,
    organization_type: proposalData.organizationType,
    company_name: proposalData.companyName || null,
    primary_challenge: proposalData.primaryChallenge,
    current_stack: proposalData.currentStack || [],
    urgency: proposalData.urgency,
    architecture_title: proposalData.architectureTitle,
    diagnostic_summary: proposalData.diagnosticSummary,
    estimated_timeline: proposalData.estimatedTimeline,
    recommended_stack: proposalData.recommendedStack || [],
    executive_message: proposalData.executiveMessage,
    status: 'converted',
    created_at: new Date().toISOString(),
  };

  cachedProposals.unshift(record);

  sendProposalAutomation(proposalData).catch((err) => {
    console.error('[Worker Automation] Error in background email task:', err);
  });

  // AUTOMATION 1: Automatically create Opportunity + Company + Contact in CRM & Portal
  const autoOpportunity = await autoProvisionCrmFromWebLead({
    source: 'web_diagnostic',
    clientName: proposalData.clientName || proposalData.companyName || 'Prospecto Diagnóstico IA',
    clientEmail: proposalData.clientEmail || '',
    clientPhone: proposalData.clientPhone || '',
    companyName: proposalData.companyName || proposalData.organizationType || '',
    title: proposalData.architectureTitle || 'Diagnóstico de Arquitectura Tecnológica',
    notes: `Diagnóstico IA: ${proposalData.diagnosticSummary || ''}\nUrgencia: ${proposalData.urgency || 'Media'}\nStack: ${(proposalData.currentStack || []).join(', ')}`,
    rawTextForCategory: `${proposalData.primaryChallenge || ''} ${proposalData.architectureTitle || ''}`,
  });

  if (!supabase) {
    return res.json({ success: true, mocked: true, data: record, opportunity: autoOpportunity });
  }

  try {
    const { data, error } = await supabase.from('proposals').insert([record]);

    if (error) {
      console.error('Error saving proposal to Supabase:', error);
      return res.json({ success: true, mocked: true, data: record, opportunity: autoOpportunity });
    }

    return res.json({ success: true, data: data || record, opportunity: autoOpportunity });
  } catch (err: any) {
    console.error('Exception saving proposal to Supabase:', err);
    return res.json({ success: true, mocked: true, data: record, opportunity: autoOpportunity });
  }
});

// Private server-side endpoint for saving contact inquiries
app.post('/api/save-contact', async (req, res) => {
  const inquiryData = req.body || {};
  const record = {
    id: `cont-${Date.now()}`,
    name: inquiryData.name,
    email: inquiryData.email,
    company: inquiryData.company || null,
    service_area: inquiryData.serviceArea,
    requirements: inquiryData.requirements,
    status: 'converted',
    created_at: inquiryData.createdAt || new Date().toISOString(),
  };

  cachedContacts.unshift(record);

  sendContactAutomation(inquiryData).catch((err) => {
    console.error('[Worker Automation] Error in background email task:', err);
  });

  // AUTOMATION 1: Automatically create Opportunity + Company + Contact in CRM & Portal
  const autoOpportunity = await autoProvisionCrmFromWebLead({
    source: 'contact_form',
    clientName: inquiryData.name || 'Prospecto Web',
    clientEmail: inquiryData.email || '',
    clientPhone: inquiryData.phone || '',
    companyName: inquiryData.company || '',
    title: `Consulta: ${inquiryData.serviceArea || 'Arquitectura & Consultoría'}`,
    notes: inquiryData.requirements || '',
    rawTextForCategory: `${inquiryData.serviceArea || ''} ${inquiryData.requirements || ''}`,
  });

  if (!supabase) {
    return res.json({ success: true, mocked: true, data: record, opportunity: autoOpportunity });
  }

  try {
    const { data, error } = await supabase.from('contact_inquiries').insert([record]);

    if (error) {
      console.error('Error saving contact to Supabase:', error);
      return res.json({ success: true, mocked: true, data: record, opportunity: autoOpportunity });
    }

    return res.json({ success: true, data: data || record, opportunity: autoOpportunity });
  } catch (err: any) {
    console.error('Exception saving contact to Supabase:', err);
    return res.json({ success: true, mocked: true, data: record, opportunity: autoOpportunity });
  }
});

// Public Endpoint: Dispatch AI Consultation Study by Email + Auto-Provision CRM & Client Portal
app.post('/api/send-ai-study', async (req, res) => {
  const {
    clientName,
    clientEmail,
    companyName,
    phone,
    blueprint,
  } = req.body || {};

  const cleanEmail = (clientEmail || '').trim().toLowerCase();
  const cleanName = (clientName || '').trim() || (cleanEmail ? cleanEmail.split('@')[0] : 'Ejecutivo');
  const cleanCompany = (companyName || '').trim() || 'Cuenta Individual / Evaluación Técnica';
  const cleanPhone = (phone || '').trim();

  if (!cleanEmail || !/\S+@\S+\.\S+/.test(cleanEmail)) {
    return res.status(400).json({
      success: false,
      error: 'Por favor ingresá un correo electrónico válido para enviarte el estudio técnico.',
    });
  }

  const resolvedBlueprint =
    blueprint && blueprint.solutionTitle
      ? blueprint
      : buildCustomSolutionBlueprint(blueprint?.query || 'Arquitectura de Base Tecnológica & IA Services');

  const servicesSummary = (resolvedBlueprint.tailoredServices || [])
    .map((s: any) => `${s.code}. ${s.title} (${s.deliverable})`)
    .join(' | ');

  // 1. Auto-provision Company, Contact (with Portal access) and Kanban Opportunity
  let provisionedOpp: any = null;
  let matchedContact: any = null;
  try {
    provisionedOpp = await autoProvisionCrmFromWebLead({
      source: 'web_diagnostic',
      clientName: cleanName,
      clientEmail: cleanEmail,
      clientPhone: cleanPhone,
      companyName: cleanCompany,
      title: `Estudio IA: ${resolvedBlueprint.solutionTitle}`,
      rawTextForCategory: `${resolvedBlueprint.primaryVertical || ''} ${resolvedBlueprint.solutionTitle || ''} ${resolvedBlueprint.query || ''}`,
      notes: `[ESTUDIO TÉCNICO IA ENVIADO POR EMAIL]\nConsulta: ${resolvedBlueprint.query}\nDiagnóstico: ${resolvedBlueprint.executiveDiagnosis}\nMódulos: ${servicesSummary}\nPlazo estimado: ${resolvedBlueprint.estimatedTimeline}`,
    });
    if (provisionedOpp?.contactId) {
      matchedContact = cachedCrmContacts.find((c) => c.id === provisionedOpp.contactId);
    }
  } catch (err) {
    console.error('[send-ai-study] Error provisioning CRM lead:', err);
  }

  const portalCredentials = {
    username: matchedContact?.username || cleanEmail,
    password: matchedContact?.password || 'cliente2026',
  };

  // 2. Dispatch complete AI Technical Study HTML email via Resend
  const emailResult = await sendAiStudyEmail({
    clientName: cleanName,
    clientEmail: cleanEmail,
    companyName: cleanCompany,
    phone: cleanPhone,
    blueprint: resolvedBlueprint,
    portalCredentials,
  });

  // 3. Prepare direct WhatsApp link to Gastón with the study reference
  const waCfg = getWhatsAppConfig();
  const targetWaPhone = normalizePhoneE164(waCfg.businessPhone || '5492995137574');
  const waText = encodeURIComponent(
    `Hola Gastón, acabo de generar y descargar en gastonbarea.com el Estudio Técnico IA: "${resolvedBlueprint.solutionTitle}" (Consulta: "${resolvedBlueprint.query}"). Mi correo es ${cleanEmail}. Me gustaría avanzar con una revisión.`
  );
  const waMeUrl = `https://wa.me/${targetWaPhone}?text=${waText}`;

  return res.json({
    success: true,
    emailSent: emailResult.success,
    emailProvider: emailResult.provider,
    portalAccount: portalCredentials,
    opportunity: provisionedOpp || null,
    waMeUrl,
    message:
      '¡Estudio técnico enviado a tu correo electrónico y vinculado a tu Portal de Clientes!',
  });
});

// Supabase Webhook Endpoint for external database event triggers
app.post('/api/webhooks/supabase', async (req, res) => {
  try {
    const webhookSecret = (process.env.WEBHOOK_SECRET || '').trim();
    const providedSecret = String(req.headers['x-webhook-secret'] || req.query.secret || '').trim();

    if (!webhookSecret || !safeEqualStrings(providedSecret, webhookSecret)) {
      return res.status(401).json({ error: 'Unauthorized webhook call' });
    }

    const { type, table, record } = req.body || {};
    console.log(`[Supabase Webhook] Received ${type} event on table "${table}"`);

    if (type === 'INSERT' && record) {
      if (table === 'proposals') {
        await sendProposalAutomation({
          organizationType: record.organization_type,
          companyName: record.company_name,
          primaryChallenge: record.primary_challenge,
          currentStack: record.current_stack,
          urgency: record.urgency,
          architectureTitle: record.architecture_title,
          diagnosticSummary: record.diagnostic_summary,
          estimatedTimeline: record.estimated_timeline,
          recommendedStack: record.recommended_stack,
          executiveMessage: record.executive_message,
          clientEmail: record.client_email,
        });
      } else if (table === 'contact_inquiries') {
        await sendContactAutomation({
          name: record.name,
          email: record.email,
          company: record.company,
          serviceArea: record.service_area,
          requirements: record.requirements,
        });
      }
    }

    return res.json({ received: true, table, type });
  } catch (err: any) {
    console.error('[Supabase Webhook] Processing error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// --- BACKEND ADMIN & VERIFIED AUTHENTICATION API ---

// 1.0 Direct Admin Login with Username/Email + Password
app.post('/api/admin/auth/login', (req, res) => {
  const { usernameOrEmail, email, username, password, rememberMe } = req.body || {};
  const identifier = (usernameOrEmail || email || username || '').toLowerCase().trim();
  const clientIp = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '127.0.0.1';

  const validIdentifiers = [
    'gastonbarea.com@gmail.com',
    'notificaciones@gastonbarea.com',
    'gaston@gastonbarea.com',
    'admin@gastonbarea.com',
    'gaston.barea',
    'gastonbarea',
    'gaston',
    'admin',
  ];
  const masterPasskey = process.env.ADMIN_PASSKEY || 'gaston2026';
  const isValidIdentifier = validIdentifiers.includes(identifier);
  const isValidPassword = typeof password === 'string' && safeEqualStrings(password, masterPasskey);

  if (!isValidIdentifier || !isValidPassword) {
    return res.status(401).json({
      success: false,
      error: 'Usuario o contraseña incorrectos. Verifica tus credenciales de administrador.',
    });
  }

  const sessionToken = issueSignedAdminToken();
  const durationHours = rememberMe ? 72 : 24;
  const expiresAt = Date.now() + durationHours * 60 * 60 * 1000;

  const resolvedEmail = identifier.includes('@') ? identifier : 'gastonbarea.com@gmail.com';
  const sessionUser: AdminSession = {
    token: sessionToken,
    email: resolvedEmail,
    name: 'Gastón Barea',
    role: 'Director & Software Architect',
    createdAt: new Date().toISOString(),
    expiresAt,
    ip: clientIp,
  };

  activeAdminSessions.set(sessionToken, sessionUser);

  return res.json({
    success: true,
    token: sessionToken,
    user: {
      email: sessionUser.email,
      name: sessionUser.name,
      role: sessionUser.role,
      verifiedAt: sessionUser.createdAt,
      expiresAt: new Date(expiresAt).toISOString(),
    },
    message: 'Sesión administrativa iniciada correctamente.',
  });
});

// 1.1 Verified Login Step 1: Validate Email + Password & Generate 2FA Code
app.post('/api/admin/auth/verify-step-1', (req, res) => {
  const { email, password } = req.body || {};
  const clientIp = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '127.0.0.1';
  const trackKey = `${clientIp}_${email || 'root'}`;

  // Check Brute Force Protection
  const tracker = loginAttemptTracker.get(trackKey);
  if (tracker && tracker.lockedUntil > Date.now()) {
    const remainingSeconds = Math.ceil((tracker.lockedUntil - Date.now()) / 1000);
    return res.status(429).json({
      success: false,
      error: `Demasiados intentos fallidos. Panel bloqueado por seguridad durante ${remainingSeconds} segundos.`,
    });
  }

  const validEmails = [
    'gastonbarea.com@gmail.com',
    'notificaciones@gastonbarea.com',
    'gaston@gastonbarea.com',
    'admin@gastonbarea.com',
    'admin',
  ];
  const masterPasskey = process.env.ADMIN_PASSKEY || 'gaston2026';

  const normalizedEmail = (email || '').toLowerCase().trim();
  const isValidEmail = validEmails.includes(normalizedEmail) || normalizedEmail === 'gaston';
  const isValidPassword = typeof password === 'string' && safeEqualStrings(password, masterPasskey);

  if (!isValidEmail || !isValidPassword) {
    const currentAttempts = (tracker?.count || 0) + 1;
    const lockedUntil = currentAttempts >= 5 ? Date.now() + 120 * 1000 : 0;
    loginAttemptTracker.set(trackKey, { count: currentAttempts, lockedUntil });

    return res.status(401).json({
      success: false,
      error: 'Credenciales inválidas. Verifica tu correo oficial y contraseña maestra.',
      attemptsLeft: Math.max(0, 5 - currentAttempts),
    });
  }

  // Generate 6-Digit Secure OTP Code
  const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
  const expiresAt = Date.now() + 10 * 60 * 1000; // 10 minutes

  activeOtpCodes.set(normalizedEmail, {
    code: otpCode,
    expiresAt,
    attempts: 0,
  });

  console.log(`[Verified Auth 2FA] OTP generado para ${normalizedEmail}: ${otpCode}`);

  return res.json({
    success: true,
    requireVerificationCode: true,
    email: normalizedEmail,
    maskedEmail: maskEmail(normalizedEmail),
    expiresInSeconds: 600,
    // Dev hint to facilitate verification in staging/preview
    otpHint: otpCode,
    message: `Código de verificación de 6 dígitos generado para ${maskEmail(normalizedEmail)}`,
  });
});

// 1.2 Verified Login Step 2: Validate 2FA OTP & Issue Secure Session Token
app.post('/api/admin/auth/verify-step-2', (req, res) => {
  const { email, code, rememberMe } = req.body || {};
  const normalizedEmail = (email || '').toLowerCase().trim();
  const clientIp = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '127.0.0.1';

  const otpData = activeOtpCodes.get(normalizedEmail);
  const isOtpValid = Boolean(
    otpData && typeof code === 'string' && safeEqualStrings(otpData.code, code) && Date.now() <= otpData.expiresAt
  );

  if (!isOtpValid) {
    if (otpData) {
      otpData.attempts += 1;
      if (otpData.attempts >= 4) {
        activeOtpCodes.delete(normalizedEmail);
        return res.status(401).json({
          success: false,
          error: 'Código expirado o intentos máximos alcanzados. Solicita un nuevo código.',
        });
      }
    }
    return res.status(401).json({
      success: false,
      error: 'Código de verificación incorrecto o expirado.',
    });
  }

  // Clear OTP once used
  activeOtpCodes.delete(normalizedEmail);

  // Generate cryptographic HMAC-signed session token
  const sessionToken = issueSignedAdminToken();
  const durationHours = rememberMe ? 72 : 12;
  const expiresAt = Date.now() + durationHours * 60 * 60 * 1000;

  const sessionUser: AdminSession = {
    token: sessionToken,
    email: normalizedEmail || 'gastonbarea.com@gmail.com',
    name: 'Gastón Barea',
    role: 'Super Admin & Owner',
    createdAt: new Date().toISOString(),
    expiresAt,
    ip: clientIp,
  };

  activeAdminSessions.set(sessionToken, sessionUser);

  return res.json({
    success: true,
    token: sessionToken,
    user: {
      email: sessionUser.email,
      name: sessionUser.name,
      role: sessionUser.role,
      verifiedAt: sessionUser.createdAt,
      expiresAt: new Date(expiresAt).toISOString(),
    },
    message: 'Acceso verificado exitosamente. Sesión segura activa.',
  });
});

// 1.3 Resend Verification Code
app.post('/api/admin/auth/resend-code', (req, res) => {
  const { email } = req.body || {};
  const normalizedEmail = (email || '').toLowerCase().trim();

  const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
  const expiresAt = Date.now() + 10 * 60 * 1000;

  activeOtpCodes.set(normalizedEmail, {
    code: otpCode,
    expiresAt,
    attempts: 0,
  });

  console.log(`[Verified Auth 2FA] Nuevo OTP reenviado para ${normalizedEmail}: ${otpCode}`);

  return res.json({
    success: true,
    maskedEmail: maskEmail(normalizedEmail),
    otpHint: otpCode,
    message: `Nuevo código enviado a ${maskEmail(normalizedEmail)}`,
  });
});

// 1.4 Validate Current Active Session
app.get('/api/admin/auth/verify-session', (req, res) => {
  const token = (req.headers['x-admin-token'] as string) || (req.headers.authorization?.replace(/^Bearer\s+/i, ''));
  const session = resolveAdminSession(token);

  if (session) {
    return res.json({
      success: true,
      authenticated: true,
      user: {
        email: session.email,
        name: session.name,
        role: session.role,
        verifiedAt: session.createdAt,
        expiresAt: new Date(session.expiresAt).toISOString(),
      },
    });
  }

  return res.status(401).json({ success: false, authenticated: false, error: 'Sesión no válida o expirada' });
});

// 1.5 Secure Logout
app.post('/api/admin/auth/logout', (req, res) => {
  const token = (req.headers['x-admin-token'] as string) || (req.headers.authorization?.replace(/^Bearer\s+/i, ''));
  if (token) {
    activeAdminSessions.delete(token);
  }
  return res.json({ success: true, message: 'Sesión finalizada de forma segura' });
});

// 1.6 Legacy Direct Authentication Check (Backwards Compatibility)
app.post('/api/admin/auth', (req, res) => {
  const { passkey } = req.body || {};
  const masterPasskey = process.env.ADMIN_PASSKEY || 'gaston2026';
  if (typeof passkey === 'string' && safeEqualStrings(passkey, masterPasskey)) {
    const sessionToken = issueSignedAdminToken();
    activeAdminSessions.set(sessionToken, {
      token: sessionToken,
      email: 'gastonbarea.com@gmail.com',
      name: 'Gastón Barea',
      role: 'Super Admin & Owner',
      createdAt: new Date().toISOString(),
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      ip: '127.0.0.1',
    });
    return res.json({ success: true, token: sessionToken, message: 'Autenticación exitosa' });
  }
  return res.status(401).json({ success: false, error: 'Clave de autor incorrecta' });
});

// 2. Public & Dynamic Site Configuration
app.get('/api/site-config', async (_req, res) => {
  if (supabase) {
    try {
      await ensureSupabaseSeeded();
      const { data, error } = await supabase
        .from('site_settings')
        .select('config')
        .eq('id', 'current')
        .single();

      if (!error && data?.config) {
        cachedSiteConfig = { ...cachedSiteConfig, ...data.config };
        return res.json({ success: true, config: cachedSiteConfig, ...cachedSiteConfig });
      }
    } catch (err) {
      console.warn('Supabase site-config fetch fallback:', err);
    }
  }
  return res.json({ success: true, config: cachedSiteConfig, ...cachedSiteConfig });
});

// 3. Admin: Update Site Configuration
app.put('/api/admin/site-config', requireAdminAuth, async (req, res) => {
  const updatedConfig = req.body.config || req.body;
  cachedSiteConfig = { ...cachedSiteConfig, ...updatedConfig };

  if (supabase) {
    try {
      await supabase.from('site_settings').upsert({
        id: 'current',
        config: cachedSiteConfig,
        updated_at: new Date().toISOString(),
      });
    } catch (err) {
      console.error('Error saving site_settings to Supabase:', err);
    }
  }

  return res.json({ success: true, config: cachedSiteConfig });
});

// 4. Public Blog Posts (Published)
app.get('/api/blog/posts', async (_req, res) => {
  if (supabase) {
    try {
      const { data, error } = await supabase
        .from('blog_posts')
        .select('*')
        .order('published_at', { ascending: false });

      if (!error && data && data.length > 0) {
        // Map database columns to camelCase
        const mapped = data.map((d: any) => ({
          id: d.id,
          slug: d.slug,
          title: d.title,
          excerpt: d.excerpt,
          category: d.category,
          coverImage: d.cover_image,
          publishedAt: d.published_at,
          readTime: d.read_time,
          featured: d.featured,
          author: d.author,
          tags: d.tags || [],
          blocks: d.blocks || [],
        }));
        cachedBlogPosts = mapped;
        return res.json({ success: true, posts: mapped });
      }
    } catch (err) {
      console.warn('Supabase blog fetch fallback:', err);
    }
  }
  return res.json({ success: true, posts: cachedBlogPosts });
});

// 5. Admin: List All Blog Posts
app.get('/api/admin/blog/posts', requireAdminAuth, async (_req, res) => {
  if (supabase) {
    try {
      const { data, error } = await supabase
        .from('blog_posts')
        .select('*')
        .order('created_at', { ascending: false });

      if (!error && data) {
        return res.json({ success: true, posts: data });
      }
    } catch (err) {
      console.error(err);
    }
  }
  return res.json({ success: true, posts: cachedBlogPosts });
});

// 6. Admin: Create or Update Blog Post
app.post('/api/admin/blog/posts', requireAdminAuth, async (req, res) => {
  const post = req.body;
  const existingIndex = cachedBlogPosts.findIndex((p: any) => p.id === post.id);
  if (existingIndex >= 0) {
    cachedBlogPosts[existingIndex] = post;
  } else {
    cachedBlogPosts.unshift(post);
  }

  if (supabase) {
    try {
      await supabase.from('blog_posts').upsert({
        id: post.id,
        slug: post.slug,
        title: post.title,
        excerpt: post.excerpt,
        category: post.category,
        cover_image: post.coverImage || null,
        published_at: post.publishedAt || new Date().toISOString().split('T')[0],
        read_time: post.readTime || '5 min',
        featured: post.featured || false,
        author: post.author,
        tags: post.tags || [],
        blocks: post.blocks || [],
      });
    } catch (err) {
      console.error('Error saving post to Supabase:', err);
    }
  }

  return res.json({ success: true, post });
});

// 7. Admin: Delete Blog Post
app.delete('/api/admin/blog/posts/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  cachedBlogPosts = cachedBlogPosts.filter((p: any) => p.id !== id);

  if (supabase) {
    try {
      await supabase.from('blog_posts').delete().eq('id', id);
    } catch (err) {
      console.error('Error deleting post from Supabase:', err);
    }
  }

  return res.json({ success: true, id });
});

// 8. Admin: Get Leads (Proposals & Inquiries)
app.get('/api/admin/leads', requireAdminAuth, async (_req, res) => {
  let proposals: any[] = [...cachedProposals];
  let contacts: any[] = [...cachedContacts];

  if (supabase) {
    try {
      const [pRes, cRes] = await Promise.all([
        supabase.from('proposals').select('*').order('created_at', { ascending: false }).limit(50),
        supabase.from('contact_inquiries').select('*').order('created_at', { ascending: false }).limit(50),
      ]);

      if (!pRes.error && pRes.data && pRes.data.length > 0) proposals = pRes.data;
      if (!cRes.error && cRes.data && cRes.data.length > 0) contacts = cRes.data;
    } catch (err) {
      console.error('Error reading leads from Supabase:', err);
    }
  }

  return res.json({ success: true, proposals, contactInquiries: contacts });
});

// 9. Admin: Update Lead Status
app.patch('/api/admin/leads/:type/:id', requireAdminAuth, async (req, res) => {
  const { type, id } = req.params;
  const { status } = req.body;
  const table = type === 'proposals' ? 'proposals' : 'contact_inquiries';

  if (type === 'proposals') {
    const idx = cachedProposals.findIndex((p) => p.id === id);
    if (idx >= 0) cachedProposals[idx].status = status;
  } else {
    const idx = cachedContacts.findIndex((c) => c.id === id);
    if (idx >= 0) cachedContacts[idx].status = status;
  }

  if (supabase) {
    try {
      await supabase.from(table).update({ status }).eq('id', id);
      return res.json({ success: true });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  return res.json({ success: true, mocked: true });
});

// ==========================================
// CRM API ENDPOINTS (Vercel & Supabase)
// ==========================================

// 10. CRM: Get Overview & Metrics
app.get('/api/crm/overview', requireAdminAuth, async (_req, res) => {
  // If Supabase is connected, attempt sync
  if (supabase) {
    try {
      await ensureSupabaseSeeded();
      await hydratePortalAndStockFromSupabase();
      const [oppsRes, quotesRes, paysRes, configRes, compsRes, cntsRes] = await Promise.all([
        supabase.from('crm_opportunities').select('*').order('created_at', { ascending: false }),
        supabase.from('crm_quotes').select('*').order('created_at', { ascending: false }),
        supabase.from('crm_payments').select('*').order('created_at', { ascending: false }),
        supabase.from('crm_settings').select('*').eq('id', 'payment_gateways').single(),
        supabase.from('crm_companies').select('*').order('created_at', { ascending: false }),
        supabase.from('crm_contacts').select('*').order('created_at', { ascending: false }),
      ]);

      if (!oppsRes.error && oppsRes.data && oppsRes.data.length > 0) {
        cachedOpportunities = oppsRes.data.map((o: any) => ({
          id: o.id,
          title: o.title,
          clientName: o.client_name,
          clientEmail: o.client_email,
          clientPhone: o.client_phone,
          company: o.company,
          companyId: o.company_id,
          contactId: o.contact_id,
          serviceCategory: o.service_category,
          stage: o.stage,
          value: Number(o.value) || 0,
          currency: o.currency || 'USD',
          probability: Number(o.probability) || 0,
          expectedCloseDate: o.expected_close_date,
          notes: o.notes,
          source: o.source,
          createdAt: o.created_at,
          updatedAt: o.updated_at,
          linkedQuoteId: o.linked_quote_id,
        }));
      }

      if (!quotesRes.error && quotesRes.data && quotesRes.data.length > 0) {
        cachedQuotes = quotesRes.data.map((q: any) => ({
          id: q.id,
          quoteNumber: q.quote_number,
          opportunityId: q.opportunity_id,
          clientName: q.client_name,
          clientEmail: q.client_email,
          clientCompany: q.client_company,
          clientTaxId: q.client_tax_id,
          serviceCategory: q.service_category,
          title: q.title,
          currency: q.currency || 'USD',
          items: q.items || [],
          subtotal: Number(q.subtotal) || 0,
          taxPercent: Number(q.tax_percent) || 0,
          total: Number(q.total) || 0,
          timeline: q.timeline,
          milestones: q.milestones || [],
          termsAndConditions: q.terms_and_conditions || [],
          status: q.status,
          validUntil: q.valid_until,
          createdAt: q.created_at,
          updatedAt: q.updated_at,
          preferredPaymentMethod: q.preferred_payment_method,
          paymentLink: q.payment_link,
        }));
      }

      if (!paysRes.error && paysRes.data && paysRes.data.length > 0) {
        cachedPayments = paysRes.data.map((p: any) => ({
          id: p.id,
          quoteId: p.quote_id,
          opportunityId: p.opportunity_id,
          clientName: p.client_name,
          amount: Number(p.amount) || 0,
          currency: p.currency || 'USD',
          method: p.method,
          status: p.status,
          transactionRef: p.transaction_ref,
          notes: p.notes,
          createdAt: p.created_at,
          confirmedAt: p.confirmed_at,
        }));
      }

      if (!configRes.error && configRes.data?.config) {
        cachedPaymentConfig = configRes.data.config;
      }

      if (!compsRes.error && compsRes.data && compsRes.data.length > 0) {
        cachedCrmCompanies = compsRes.data.map((c: any) => ({
          id: c.id,
          name: c.name,
          taxId: c.tax_id,
          industry: c.industry,
          website: c.website,
          phone: c.phone,
          email: c.email,
          location: c.location || 'Argentina',
          tier: c.tier || 'pyme',
          notes: c.notes,
          createdAt: c.created_at,
          updatedAt: c.updated_at,
        }));
      }

      if (!cntsRes.error && cntsRes.data && cntsRes.data.length > 0) {
        cachedCrmContacts = cntsRes.data.map((c: any) => ({
          id: c.id,
          fullName: c.full_name,
          email: c.email,
          username: c.username,
          password: c.password || 'cliente2026',
          phone: c.phone,
          roleTitle: c.role_title,
          contactType: c.contact_type || 'individual',
          companyId: c.company_id,
          companyName: c.company_name,
          portalAccessStatus: c.portal_access_status || 'active',
          hasActiveService: Boolean(c.has_active_service),
          linkedProjectId: c.linked_project_id,
          notes: c.notes,
          createdAt: c.created_at,
          updatedAt: c.updated_at,
        }));
      }
    } catch (err) {
      console.warn('Supabase CRM fetch fallback to memory:', err);
    }
  }

  // Calculate high-level pipeline metrics
  const activeOpportunities = cachedOpportunities.filter(
    (o) => o.stage !== 'won' && o.stage !== 'lost'
  );
  const totalPipelineUsd = activeOpportunities
    .filter((o) => o.currency === 'USD')
    .reduce((acc, curr) => acc + (curr.value || 0), 0);
  const totalPipelineArs = activeOpportunities
    .filter((o) => o.currency === 'ARS')
    .reduce((acc, curr) => acc + (curr.value || 0), 0);

  const wonOpps = cachedOpportunities.filter((o) => o.stage === 'won');
  const wonUsd = wonOpps
    .filter((o) => o.currency === 'USD')
    .reduce((acc, curr) => acc + (curr.value || 0), 0);

  const totalCollectedUsd = cachedPayments
    .filter((p) => p.status === 'confirmed' && p.currency === 'USD')
    .reduce((acc, curr) => acc + (curr.amount || 0), 0);

  return res.json({
    success: true,
    data: {
      opportunities: cachedOpportunities,
      quotes: cachedQuotes,
      payments: cachedPayments,
      paymentConfig: cachedPaymentConfig,
      companies: cachedCrmCompanies,
      contacts: cachedCrmContacts.map((c) => stripContactPassword(c)),
      serviceStock: cachedServiceStock,
      metrics: {
        totalOpportunities: cachedOpportunities.length,
        activeOpportunitiesCount: activeOpportunities.length,
        wonCount: wonOpps.length,
        totalPipelineUsd,
        totalPipelineArs,
        wonUsd,
        totalCollectedUsd,
        quotesSentCount: cachedQuotes.filter((q) => q.status === 'sent').length,
        companiesCount: cachedCrmCompanies.length,
        contactsCount: cachedCrmContacts.length,
      },
    },
  });
});

// Helper to ensure a Company and Contact exist in the CRM Agenda & Portal Clientes when an Opportunity is created
function syncContactAndCompanyFromOpportunity(opp: {
  clientName?: string;
  clientEmail?: string;
  clientPhone?: string;
  company?: string;
  companyId?: string;
  contactId?: string;
  stage?: string;
  employeeCount?: number;
  employeeRangeLabel?: string;
  password?: string;
  username?: string;
}) {
  let resolvedCompanyId = opp.companyId;
  const cleanCompanyName = (opp.company || '').trim();

  if (cleanCompanyName && !resolvedCompanyId) {
    const existingCompany = cachedCrmCompanies.find(
      (c) => c.name.toLowerCase() === cleanCompanyName.toLowerCase()
    );
    if (existingCompany) {
      resolvedCompanyId = existingCompany.id;
      if (opp.employeeCount) {
        (existingCompany as any).employeeCount = opp.employeeCount;
        (existingCompany as any).employeeRangeLabel = opp.employeeRangeLabel;
      }
    } else {
      const empCount = opp.employeeCount || 5;
      const newCompany = {
        id: `cmp-${Date.now()}`,
        name: cleanCompanyName,
        industry: 'Tecnología & Operaciones',
        phone: opp.clientPhone || '',
        email: opp.clientEmail || '',
        tier: empCount >= 50 ? ('enterprise' as const) : empCount > 5 ? ('pyme' as const) : ('startup' as const),
        employeeCount: empCount,
        employeeRangeLabel: opp.employeeRangeLabel || `Hasta ${empCount} empleados`,
        notes: `Empresa incorporada automáticamente desde ARN (${opp.employeeRangeLabel || `Dotación: ${empCount} empleados`}).`,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      cachedCrmCompanies.unshift(newCompany);
      resolvedCompanyId = newCompany.id;
    }
  }

  let resolvedContactId = opp.contactId;
  const cleanEmail = (opp.clientEmail || '').trim().toLowerCase();
  const cleanName = (opp.clientName || '').trim();
  const cleanPassword = (opp.password || '').trim();
  const cleanUsername = (opp.username || '').trim().toLowerCase();

  if ((cleanEmail || cleanName) && !resolvedContactId) {
    const existingContact = cachedCrmContacts.find(
      (c) =>
        (cleanEmail && c.email.toLowerCase() === cleanEmail) ||
        (!cleanEmail && c.fullName.toLowerCase() === cleanName.toLowerCase())
    );
    if (existingContact) {
      resolvedContactId = existingContact.id;
      if (cleanPassword) {
        existingContact.password = cleanPassword;
      }
      if (cleanUsername) {
        existingContact.username = cleanUsername;
      }
      if (opp.clientPhone && !existingContact.phone) {
        existingContact.phone = opp.clientPhone;
      }
      if (resolvedCompanyId && !existingContact.companyId) {
        existingContact.companyId = resolvedCompanyId;
        existingContact.companyName = cleanCompanyName;
        existingContact.contactType = 'corporate_member';
      }
    } else if (cleanName) {
      const generatedEmail =
        cleanEmail ||
        `${cleanName.toLowerCase().replace(/[^a-z0-9]/g, '.')}@portal.gastonbarea.com`;
      const generatedUsername =
        cleanUsername ||
        generatedEmail.split('@')[0].replace(/[^a-z0-9._-]/g, '') ||
        `usuario.${Date.now().toString().slice(-4)}`;
      const newContact = {
        id: `cnt-${Date.now()}`,
        fullName: cleanName,
        email: generatedEmail,
        username: generatedUsername,
        password: cleanPassword || 'cliente2026',
        phone: opp.clientPhone || '',
        roleTitle: cleanCompanyName ? 'Representante Corporativo' : 'Contacto Individual',
        contactType: cleanCompanyName ? ('corporate_member' as const) : ('individual' as const),
        companyId: resolvedCompanyId,
        companyName: cleanCompanyName || undefined,
        portalAccessStatus: 'active' as const,
        hasActiveService: opp.stage === 'won',
        notes: 'Usuario registrado desde ARN con acceso al tratamiento de presupuestos en Portal Clientes.',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      cachedCrmContacts.unshift(newContact);
      resolvedContactId = newContact.id;
    }
  }

  return { companyId: resolvedCompanyId, contactId: resolvedContactId };
}

// 10.1 CRM Agenda: Companies & Individual Contacts Directory CRUD
app.get('/api/crm/directory', requireAdminAuth, (_req, res) => {
  return res.json({
    success: true,
    companies: cachedCrmCompanies,
    contacts: cachedCrmContacts,
  });
});

app.post('/api/crm/companies', requireAdminAuth, async (req, res) => {
  const body = req.body || {};
  if (!body.name || !String(body.name).trim()) {
    return res.status(400).json({ error: 'El nombre de la empresa o corporación es requerido.' });
  }
  const newCompany = {
    id: body.id || `cmp-${Date.now()}`,
    name: String(body.name).trim(),
    taxId: body.taxId || '',
    industry: body.industry || 'Tecnología & Producción',
    website: body.website || '',
    phone: body.phone || '',
    email: body.email || '',
    location: body.location || 'Argentina',
    tier: body.tier || 'pyme',
    notes: body.notes || '',
    createdAt: body.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  cachedCrmCompanies.unshift(newCompany);

  if (supabase) {
    try {
      await supabase.from('crm_companies').upsert({
        id: newCompany.id,
        name: newCompany.name,
        tax_id: newCompany.taxId || null,
        industry: newCompany.industry,
        website: newCompany.website || null,
        phone: newCompany.phone || null,
        email: newCompany.email || null,
        location: newCompany.location,
        tier: newCompany.tier,
        notes: newCompany.notes || null,
        created_at: newCompany.createdAt,
        updated_at: newCompany.updatedAt,
      });
    } catch (err) {
      console.error('Error saving company to Supabase:', err);
    }
  }

  return res.json({ success: true, company: newCompany });
});

app.put('/api/crm/companies/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  const idx = cachedCrmCompanies.findIndex((c) => c.id === id);
  if (idx === -1) {
    return res.status(404).json({ error: 'Empresa no encontrada' });
  }
  const updated = {
    ...cachedCrmCompanies[idx],
    ...req.body,
    updatedAt: new Date().toISOString(),
  };
  cachedCrmCompanies[idx] = updated;

  // Keep grouped contacts' companyName in sync
  cachedCrmContacts = cachedCrmContacts.map((cnt) =>
    cnt.companyId === id ? { ...cnt, companyName: updated.name } : cnt
  );

  if (supabase) {
    try {
      await supabase
        .from('crm_companies')
        .update({
          name: updated.name,
          tax_id: updated.taxId || null,
          industry: updated.industry,
          website: updated.website || null,
          phone: updated.phone || null,
          email: updated.email || null,
          location: updated.location,
          tier: updated.tier,
          notes: updated.notes || null,
          updated_at: updated.updatedAt,
        })
        .eq('id', id);
    } catch (err) {
      console.error('Error updating company in Supabase:', err);
    }
  }

  return res.json({ success: true, company: updated });
});

app.delete('/api/crm/companies/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  cachedCrmCompanies = cachedCrmCompanies.filter((c) => c.id !== id);
  // Unlink contacts into individual contacts or clear companyId
  cachedCrmContacts = cachedCrmContacts.map((cnt) =>
    cnt.companyId === id ? { ...cnt, companyId: undefined, contactType: 'individual' as const } : cnt
  );

  if (supabase) {
    try {
      await supabase.from('crm_companies').delete().eq('id', id);
    } catch (err) {
      console.error('Error deleting company from Supabase:', err);
    }
  }

  return res.json({ success: true, id });
});

app.post('/api/crm/contacts', requireAdminAuth, async (req, res) => {
  const body = req.body || {};
  if (!body.fullName || !body.email) {
    return res.status(400).json({ error: 'Nombre completo y correo electrónico son requeridos.' });
  }

  const cleanEmail = String(body.email).trim().toLowerCase();
  const cleanUsername =
    (body.username ? String(body.username).trim().toLowerCase() : cleanEmail.split('@')[0]) ||
    `user.${Date.now().toString().slice(-4)}`;

  let resolvedCompanyId = body.companyId || undefined;
  let resolvedCompanyName = body.companyName || undefined;

  if (resolvedCompanyId) {
    const comp = cachedCrmCompanies.find((c) => c.id === resolvedCompanyId);
    if (comp) resolvedCompanyName = comp.name;
  } else if (resolvedCompanyName && body.contactType === 'corporate_member') {
    const existingComp = cachedCrmCompanies.find(
      (c) => c.name.toLowerCase() === String(resolvedCompanyName).trim().toLowerCase()
    );
    if (existingComp) {
      resolvedCompanyId = existingComp.id;
      resolvedCompanyName = existingComp.name;
    } else {
      const createdComp = {
        id: `cmp-${Date.now()}`,
        name: String(resolvedCompanyName).trim(),
        taxId: body.companyTaxId || '',
        industry: 'Corporación / Empresa',
        phone: body.phone || '',
        email: cleanEmail,
        location: 'Argentina',
        tier: 'pyme' as const,
        notes: 'Creada automáticamente al registrar contacto corporativo.',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      cachedCrmCompanies.unshift(createdComp);
      resolvedCompanyId = createdComp.id;
      resolvedCompanyName = createdComp.name;
    }
  }

  const rawInitialPassword =
    body.password && String(body.password).trim()
      ? String(body.password).trim()
      : crypto.randomBytes(8).toString('hex');

  const newContact = {
    id: body.id || `cnt-${Date.now()}`,
    fullName: String(body.fullName).trim(),
    email: cleanEmail,
    username: cleanUsername,
    password: hashPassword(rawInitialPassword),
    phone: body.phone || '',
    roleTitle:
      body.roleTitle ||
      (resolvedCompanyId ? 'Miembro de Corporación' : 'Contacto Individual / Profesional'),
    contactType: resolvedCompanyId ? ('corporate_member' as const) : (body.contactType || 'individual'),
    companyId: resolvedCompanyId,
    companyName: resolvedCompanyName,
    portalAccessStatus: body.portalAccessStatus || ('active' as const),
    hasActiveService: Boolean(body.hasActiveService),
    linkedProjectId: body.linkedProjectId || undefined,
    notes: body.notes || '',
    createdAt: body.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  cachedCrmContacts.unshift(newContact);

  if (supabase) {
    try {
      await supabase.from('crm_contacts').upsert({
        id: newContact.id,
        full_name: newContact.fullName,
        email: newContact.email,
        username: newContact.username,
        password: newContact.password,
        phone: newContact.phone || null,
        role_title: newContact.roleTitle,
        contact_type: newContact.contactType,
        company_id: newContact.companyId || null,
        company_name: newContact.companyName || null,
        portal_access_status: newContact.portalAccessStatus,
        has_active_service: newContact.hasActiveService,
        linked_project_id: newContact.linkedProjectId || null,
        notes: newContact.notes || null,
        created_at: newContact.createdAt,
        updated_at: newContact.updatedAt,
      });
    } catch (err) {
      console.error('Error saving contact to Supabase:', err);
    }
  }

  return res.json({ success: true, contact: stripContactPassword(newContact) });
});

app.put('/api/crm/contacts/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  const idx = cachedCrmContacts.findIndex((c) => c.id === id);
  if (idx === -1) {
    return res.status(404).json({ error: 'Contacto no encontrado' });
  }

  const body = req.body || {};
  let resolvedCompanyName = body.companyName ?? cachedCrmContacts[idx].companyName;
  if (body.companyId) {
    const comp = cachedCrmCompanies.find((c) => c.id === body.companyId);
    if (comp) resolvedCompanyName = comp.name;
  }

  const nextPassword =
    typeof body.password === 'string' && body.password.trim().length > 0
      ? hashPassword(body.password.trim())
      : cachedCrmContacts[idx].password;

  const updated = {
    ...cachedCrmContacts[idx],
    ...body,
    password: nextPassword,
    companyName: resolvedCompanyName,
    updatedAt: new Date().toISOString(),
  };
  cachedCrmContacts[idx] = updated;

  // If access was revoked, immediately invalidate any active client portal sessions for this email
  if (updated.portalAccessStatus === 'revoked' && updated.email) {
    const lowerRevokedEmail = updated.email.toLowerCase();
    for (const [tok, sess] of activeClientSessions.entries()) {
      if ((sess.email || '').toLowerCase() === lowerRevokedEmail) {
        activeClientSessions.delete(tok);
      }
    }
  }

  if (supabase) {
    try {
      await supabase
        .from('crm_contacts')
        .update({
          full_name: updated.fullName,
          email: updated.email,
          username: updated.username,
          password: updated.password,
          phone: updated.phone || null,
          role_title: updated.roleTitle,
          contact_type: updated.contactType,
          company_id: updated.companyId || null,
          company_name: updated.companyName || null,
          portal_access_status: updated.portalAccessStatus,
          has_active_service: updated.hasActiveService,
          linked_project_id: updated.linkedProjectId || null,
          notes: updated.notes || null,
          updated_at: updated.updatedAt,
        })
        .eq('id', id);
    } catch (err) {
      console.error('Error updating contact in Supabase:', err);
    }
  }

  return res.json({ success: true, contact: stripContactPassword(updated) });
});

app.delete('/api/crm/contacts/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  const targetContact = cachedCrmContacts.find((c) => c.id === id);
  if (targetContact?.email) {
    const lowerDeletedEmail = targetContact.email.toLowerCase();
    for (const [tok, sess] of activeClientSessions.entries()) {
      if ((sess.email || '').toLowerCase() === lowerDeletedEmail) {
        activeClientSessions.delete(tok);
      }
    }
  }
  cachedCrmContacts = cachedCrmContacts.filter((c) => c.id !== id);

  if (supabase) {
    try {
      await supabase.from('crm_contacts').delete().eq('id', id);
    } catch (err) {
      console.error('Error deleting contact from Supabase:', err);
    }
  }

  return res.json({ success: true, id });
});

// 11. Opportunities CRUD
app.get('/api/crm/opportunities', requireAdminAuth, (_req, res) => {
  return res.json({ success: true, opportunities: cachedOpportunities });
});

app.post('/api/crm/opportunities', requireAdminAuth, async (req, res) => {
  const body = req.body || {};
  const normalizedClientName = (body.clientName || body.name || 'Cliente Ejecutivo').trim();
  const normalizedClientEmail = (body.clientEmail || body.contactEmail || body.email || '').trim().toLowerCase();
  const normalizedClientPhone = (body.clientPhone || body.phone || '').trim();
  const normalizedCompany = (body.company || body.companyName || '').trim();
  const normalizedTitle = (body.title || body.projectTitle || 'Oportunidad de Arquitectura').trim();
  const normalizedValue = Number(body.value ?? body.estimatedBudget ?? 4800) || 4800;
  const normalizedStage =
    body.stage === 'diagnostico' || !body.stage ? 'lead' : body.stage;

  const normalizedPayload = {
    ...body,
    title: normalizedTitle,
    clientName: normalizedClientName,
    clientEmail: normalizedClientEmail,
    clientPhone: normalizedClientPhone,
    company: normalizedCompany,
    value: normalizedValue,
    stage: normalizedStage,
  };

  const syncedLinks = syncContactAndCompanyFromOpportunity(normalizedPayload);
  const newOpp = {
    ...normalizedPayload,
    id: body.id || `opp-${Date.now()}`,
    companyId: body.companyId || syncedLinks.companyId,
    contactId: body.contactId || syncedLinks.contactId,
    createdAt: body.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  cachedOpportunities.unshift(newOpp);

  const matchedContact = syncedLinks.contactId
    ? cachedCrmContacts.find((c) => c.id === syncedLinks.contactId)
    : null;
  const matchedCompany = syncedLinks.companyId
    ? cachedCrmCompanies.find((c) => c.id === syncedLinks.companyId)
    : null;

  if (supabase) {
    try {
      if (matchedCompany) {
        await supabase.from('crm_companies').upsert({
          id: matchedCompany.id,
          name: matchedCompany.name,
          industry: matchedCompany.industry,
          phone: matchedCompany.phone || null,
          email: matchedCompany.email || null,
          tier: matchedCompany.tier || 'pyme',
          notes: matchedCompany.notes || null,
          created_at: matchedCompany.createdAt,
          updated_at: matchedCompany.updatedAt,
        });
      }
      if (matchedContact) {
        await supabase.from('crm_contacts').upsert({
          id: matchedContact.id,
          full_name: matchedContact.fullName,
          email: matchedContact.email,
          username: matchedContact.username,
          password: matchedContact.password || 'cliente2026',
          phone: matchedContact.phone || null,
          role_title: matchedContact.roleTitle,
          contact_type: matchedContact.contactType,
          company_id: matchedContact.companyId || null,
          company_name: matchedContact.companyName || null,
          portal_access_status: 'active',
          has_active_service: Boolean(matchedContact.hasActiveService),
          notes: matchedContact.notes || null,
          created_at: matchedContact.createdAt,
          updated_at: matchedContact.updatedAt,
        });
      }
      await supabase.from('crm_opportunities').upsert({
        id: newOpp.id,
        title: newOpp.title,
        client_name: newOpp.clientName,
        client_email: newOpp.clientEmail,
        client_phone: newOpp.clientPhone || null,
        company: newOpp.company || null,
        service_category: newOpp.serviceCategory || 'software_architecture',
        stage: newOpp.stage || 'lead',
        value: newOpp.value || 0,
        currency: newOpp.currency || 'USD',
        probability: newOpp.probability || 45,
        expected_close_date: newOpp.expectedCloseDate || null,
        notes: newOpp.notes || null,
        source: newOpp.source || 'web_diagnostic',
        created_at: newOpp.createdAt,
        updated_at: newOpp.updatedAt,
        linked_quote_id: newOpp.linkedQuoteId || null,
      });
    } catch (err) {
      console.error('Error saving opportunity to Supabase:', err);
    }
  }

  const portalAccount = {
    username: matchedContact?.username || normalizedClientEmail,
    password: matchedContact?.password || 'cliente2026',
  };

  // If submitted from #solucion-ia public page, also dispatch the study/confirmation email in background
  if (normalizedClientEmail && (body.contactEmail || body.projectTitle)) {
    const synthesizedBp = buildCustomSolutionBlueprint(normalizedTitle);
    sendAiStudyEmail({
      clientName: normalizedClientName,
      clientEmail: normalizedClientEmail,
      companyName: normalizedCompany,
      phone: normalizedClientPhone,
      blueprint: synthesizedBp,
      portalCredentials: portalAccount,
    }).catch((err) => console.error('Background study email error:', err));
  }

  return res.json({
    success: true,
    opportunity: newOpp,
    portalAccount,
    companies: cachedCrmCompanies,
    contacts: cachedCrmContacts,
  });
});

app.put('/api/crm/opportunities/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  const index = cachedOpportunities.findIndex((o) => o.id === id);

  if (index === -1) {
    return res.status(404).json({ error: 'Oportunidad no encontrada' });
  }

  const updated = {
    ...cachedOpportunities[index],
    ...req.body,
    updatedAt: new Date().toISOString(),
  };
  cachedOpportunities[index] = updated;

  if (supabase) {
    try {
      await supabase.from('crm_opportunities').update({
        title: updated.title,
        client_name: updated.clientName,
        client_email: updated.clientEmail,
        client_phone: updated.clientPhone || null,
        company: updated.company || null,
        service_category: updated.serviceCategory,
        stage: updated.stage,
        value: updated.value,
        currency: updated.currency,
        probability: updated.probability,
        expected_close_date: updated.expectedCloseDate || null,
        notes: updated.notes || null,
        source: updated.source,
        updated_at: updated.updatedAt,
        linked_quote_id: updated.linkedQuoteId || null,
      }).eq('id', id);
    } catch (err) {
      console.error('Error updating opportunity in Supabase:', err);
    }
  }

  // AUTOMATION 3: If opportunity stage moved to 'won', auto-provision Kick-off Project in Client Portal
  let kickoffProject = null;
  if (updated.stage === 'won') {
    kickoffProject = await autoProvisionKickoffProject({
      clientName: updated.clientName,
      clientEmail: updated.clientEmail,
      clientPhone: updated.clientPhone,
      companyName: updated.company,
      projectTitle: updated.title,
      serviceCategory: updated.serviceCategory,
    });
  }

  return res.json({ success: true, opportunity: updated, kickoffProject });
});

app.delete('/api/crm/opportunities/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  cachedOpportunities = cachedOpportunities.filter((o) => o.id !== id);

  if (supabase) {
    try {
      await supabase.from('crm_opportunities').delete().eq('id', id);
    } catch (err) {
      console.error('Error deleting opportunity from Supabase:', err);
    }
  }

  return res.json({ success: true, id });
});

// 12. Convert Lead into Opportunity
app.post('/api/crm/convert-lead', requireAdminAuth, async (req, res) => {
  const { leadType, leadData } = req.body;

  let serviceCategory = 'software_architecture';
  let title = 'Oportunidad de Servicio';
  let clientName = 'Nuevo Cliente';
  let clientEmail = '';
  let company = '';
  let notes = '';
  let estimatedValue = 3000;

  if (leadType === 'proposal') {
    clientName = leadData.company_name || 'Prospecto Simulador';
    company = leadData.company_name || leadData.organization_type || '';
    clientEmail = leadData.email || '';
    title = leadData.architecture_title || 'Arquitectura de Software';
    notes = `Diagnóstico: ${leadData.diagnostic_summary || ''}\nUrgencia: ${leadData.urgency || ''}\nStack actual: ${(leadData.current_stack || []).join(', ')}`;
    
    if (leadData.primary_challenge?.includes('Odoo') || title.includes('Odoo')) {
      serviceCategory = 'odoo_erp';
      estimatedValue = 4500;
    } else if (leadData.primary_challenge?.includes('E-Commerce') || title.includes('E-Commerce')) {
      serviceCategory = 'ecommerce_b2b2c';
      estimatedValue = 4000;
    } else if (title.includes('Linux') || title.includes('Docker')) {
      serviceCategory = 'linux_docker';
      estimatedValue = 2200;
    } else if (title.includes('Inteligente') || title.includes('BI')) {
      serviceCategory = 'bi_analytics';
      estimatedValue = 3500;
    } else {
      serviceCategory = 'software_architecture';
      estimatedValue = 3800;
    }
  } else {
    // Contact inquiry
    clientName = leadData.name || 'Prospecto Web';
    clientEmail = leadData.email || '';
    company = leadData.company || '';
    title = `Consulta: ${leadData.service_area || 'Servicio Técnico'}`;
    notes = leadData.requirements || '';

    const area = (leadData.service_area || '').toLowerCase();
    if (area.includes('odoo')) serviceCategory = 'odoo_erp';
    else if (area.includes('commerce')) serviceCategory = 'ecommerce_b2b2c';
    else if (area.includes('linux') || area.includes('docker')) serviceCategory = 'linux_docker';
    else if (area.includes('cto') || area.includes('project')) serviceCategory = 'fractional_cto';
    else if (area.includes('analytics') || area.includes('bi')) serviceCategory = 'bi_analytics';
    else serviceCategory = 'software_architecture';
  }

  const newOpp = {
    id: `opp-${Date.now()}`,
    title,
    clientName,
    clientEmail,
    company,
    serviceCategory: serviceCategory as any,
    stage: 'contacted' as const,
    value: estimatedValue,
    currency: 'USD' as const,
    probability: 50,
    expectedCloseDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0],
    notes,
    source: leadType === 'proposal' ? ('web_diagnostic' as const) : ('contact_form' as const),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  cachedOpportunities.unshift(newOpp);

  if (supabase) {
    try {
      await supabase.from('crm_opportunities').upsert({
        id: newOpp.id,
        title: newOpp.title,
        client_name: newOpp.clientName,
        client_email: newOpp.clientEmail,
        company: newOpp.company || null,
        service_category: newOpp.serviceCategory,
        stage: newOpp.stage,
        value: newOpp.value,
        currency: newOpp.currency,
        probability: newOpp.probability,
        expected_close_date: newOpp.expectedCloseDate,
        notes: newOpp.notes,
        source: newOpp.source,
        created_at: newOpp.createdAt,
        updated_at: newOpp.updatedAt,
      });
    } catch (err) {
      console.error('Error saving converted opportunity to Supabase:', err);
    }
  }

  return res.json({ success: true, opportunity: newOpp });
});

// 13. Quotes CRUD
app.get('/api/crm/quotes', requireAdminAuth, (_req, res) => {
  return res.json({ success: true, quotes: cachedQuotes });
});

app.post('/api/crm/quotes', requireAdminAuth, async (req, res) => {
  const quoteData = req.body;
  const quoteNumber =
    quoteData.quoteNumber ||
    `GB-${new Date().getFullYear()}-${String(cachedQuotes.length + 1).padStart(3, '0')}`;

  const newQuote = {
    ...quoteData,
    id: quoteData.id || `quote-${Date.now()}`,
    quoteNumber,
    createdAt: quoteData.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  cachedQuotes.unshift(newQuote);

  // Link to opportunity if provided and advance stage
  if (newQuote.opportunityId) {
    const oppIdx = cachedOpportunities.findIndex((o) => o.id === newQuote.opportunityId);
    if (oppIdx >= 0) {
      cachedOpportunities[oppIdx] = {
        ...cachedOpportunities[oppIdx],
        linkedQuoteId: newQuote.quoteNumber,
        value: newQuote.total,
        currency: newQuote.currency,
        stage: 'proposal_sent',
        probability: 70,
        updatedAt: new Date().toISOString(),
      };
    }
  }

  if (supabase) {
    try {
      await supabase.from('crm_quotes').upsert({
        id: newQuote.id,
        quote_number: newQuote.quoteNumber,
        opportunity_id: newQuote.opportunityId || null,
        client_name: newQuote.clientName,
        client_email: newQuote.clientEmail,
        client_company: newQuote.clientCompany || null,
        client_tax_id: newQuote.clientTaxId || null,
        service_category: newQuote.serviceCategory,
        title: newQuote.title,
        currency: newQuote.currency,
        items: newQuote.items,
        subtotal: newQuote.subtotal,
        tax_percent: newQuote.taxPercent,
        total: newQuote.total,
        timeline: newQuote.timeline,
        milestones: newQuote.milestones,
        terms_and_conditions: newQuote.termsAndConditions,
        status: newQuote.status,
        valid_until: newQuote.validUntil,
        created_at: newQuote.createdAt,
        updated_at: newQuote.updatedAt,
        preferred_payment_method: newQuote.preferredPaymentMethod || null,
        payment_link: newQuote.paymentLink || null,
      });
    } catch (err) {
      console.error('Error saving quote to Supabase:', err);
    }
  }

  return res.json({ success: true, quote: newQuote });
});

app.put('/api/crm/quotes/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  const index = cachedQuotes.findIndex((q) => q.id === id);

  if (index === -1) {
    return res.status(404).json({ error: 'Presupuesto no encontrado' });
  }

  const updated = {
    ...cachedQuotes[index],
    ...req.body,
    updatedAt: new Date().toISOString(),
  };
  cachedQuotes[index] = updated;

  if (supabase) {
    try {
      await supabase.from('crm_quotes').update({
        client_name: updated.clientName,
        client_email: updated.clientEmail,
        client_company: updated.clientCompany || null,
        client_tax_id: updated.clientTaxId || null,
        service_category: updated.serviceCategory,
        title: updated.title,
        currency: updated.currency,
        items: updated.items,
        subtotal: updated.subtotal,
        tax_percent: updated.taxPercent,
        total: updated.total,
        timeline: updated.timeline,
        milestones: updated.milestones,
        terms_and_conditions: updated.termsAndConditions,
        status: updated.status,
        valid_until: updated.validUntil,
        updated_at: updated.updatedAt,
        preferred_payment_method: updated.preferredPaymentMethod || null,
        payment_link: updated.paymentLink || null,
      }).eq('id', id);
    } catch (err) {
      console.error('Error updating quote in Supabase:', err);
    }
  }

  return res.json({ success: true, quote: updated });
});

app.delete('/api/crm/quotes/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  cachedQuotes = cachedQuotes.filter((q) => q.id !== id);

  if (supabase) {
    try {
      await supabase.from('crm_quotes').delete().eq('id', id);
    } catch (err) {
      console.error('Error deleting quote from Supabase:', err);
    }
  }

  return res.json({ success: true, id });
});

// 14. Payments CRUD & Payment Gateways Config
app.get('/api/crm/payments', requireAdminAuth, (_req, res) => {
  return res.json({ success: true, payments: cachedPayments });
});

app.post('/api/crm/payments', requireAdminAuth, async (req, res) => {
  const newPay = {
    ...req.body,
    id: req.body.id || `pay-${Date.now()}`,
    createdAt: req.body.createdAt || new Date().toISOString(),
    confirmedAt: req.body.status === 'confirmed' ? (req.body.confirmedAt || new Date().toISOString()) : undefined,
  };

  cachedPayments.unshift(newPay);

  // If confirmed and linked to a quote, update quote milestones or opportunity + auto-provision Kick-off project
  let kickoffProject = null;
  if (newPay.status === 'confirmed') {
    const qIdx = newPay.quoteId
      ? cachedQuotes.findIndex((q) => q.id === newPay.quoteId || q.quoteNumber === newPay.quoteId)
      : -1;
    const matchedQuote = qIdx >= 0 ? cachedQuotes[qIdx] : null;

    if (matchedQuote) {
      matchedQuote.status = 'invoiced';
      const oppId = matchedQuote.opportunityId;
      if (oppId) {
        const oIdx = cachedOpportunities.findIndex((o) => o.id === oppId);
        if (oIdx >= 0) {
          cachedOpportunities[oIdx].stage = 'won';
          cachedOpportunities[oIdx].probability = 100;
          cachedOpportunities[oIdx].updatedAt = new Date().toISOString();
        }
      }
    }

    kickoffProject = await autoProvisionKickoffProject({
      clientName: newPay.clientName || matchedQuote?.clientName || 'Cliente Ejecutivo',
      clientEmail: matchedQuote?.clientEmail || '',
      companyName: matchedQuote?.clientCompany || newPay.clientName || '',
      projectTitle: matchedQuote?.title || `Proyecto ${newPay.clientName}`,
      serviceCategory: matchedQuote?.serviceCategory || 'software_architecture',
    });
  }

  if (supabase) {
    try {
      await supabase.from('crm_payments').upsert({
        id: newPay.id,
        quote_id: newPay.quoteId || null,
        opportunity_id: newPay.opportunityId || null,
        client_name: newPay.clientName,
        amount: newPay.amount,
        currency: newPay.currency,
        method: newPay.method,
        status: newPay.status,
        transaction_ref: newPay.transactionRef || null,
        notes: newPay.notes || null,
        created_at: newPay.createdAt,
        confirmed_at: newPay.confirmedAt || null,
      });
    } catch (err) {
      console.error('Error saving payment to Supabase:', err);
    }
  }

  return res.json({ success: true, payment: newPay, kickoffProject });
});

app.put('/api/crm/payments/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  const index = cachedPayments.findIndex((p) => p.id === id);

  if (index === -1) {
    return res.status(404).json({ error: 'Pago no encontrado' });
  }

  const updated = {
    ...cachedPayments[index],
    ...req.body,
  };
  if (updated.status === 'confirmed' && !updated.confirmedAt) {
    updated.confirmedAt = new Date().toISOString();
  }
  cachedPayments[index] = updated;

  if (supabase) {
    try {
      await supabase.from('crm_payments').update({
        status: updated.status,
        transaction_ref: updated.transactionRef || null,
        notes: updated.notes || null,
        confirmed_at: updated.confirmedAt || null,
      }).eq('id', id);
    } catch (err) {
      console.error('Error updating payment in Supabase:', err);
    }
  }

  return res.json({ success: true, payment: updated });
});

// 15. Payment Gateways Configuration
app.get('/api/crm/payment-config', requireAdminAuth, (_req, res) => {
  return res.json({ success: true, config: cachedPaymentConfig });
});

app.put('/api/crm/payment-config', requireAdminAuth, async (req, res) => {
  const updatedConfig = req.body.config || req.body;
  cachedPaymentConfig = { ...cachedPaymentConfig, ...updatedConfig };

  if (supabase) {
    try {
      await supabase.from('crm_settings').upsert({
        id: 'payment_gateways',
        config: cachedPaymentConfig,
        updated_at: new Date().toISOString(),
      });
    } catch (err) {
      console.error('Error saving payment config to Supabase:', err);
    }
  }

  return res.json({ success: true, config: cachedPaymentConfig });
});

// AUTOMATION 3 HELPER: Auto-Provision Client Portal Project + Kick-off Email + WhatsApp when Won or Payment Confirmed
async function autoProvisionKickoffProject(params: {
  clientName: string;
  clientEmail: string;
  clientPhone?: string;
  companyName?: string;
  projectTitle: string;
  serviceCategory?: string;
  totalAmount?: number;
  currency?: 'USD' | 'ARS';
  quoteNumber?: string;
}) {
  const cleanEmail = (params.clientEmail || '').trim().toLowerCase();
  const existing = cachedClientProjects.find(
    (p) =>
      (cleanEmail &&
        p.clientEmail.toLowerCase() === cleanEmail &&
        p.projectName === params.projectTitle) ||
      p.projectName === params.projectTitle
  );
  if (existing) return existing;

  const projectId = `proj-${Date.now().toString().slice(-6)}`;
  const today = new Date().toISOString().split('T')[0];
  const targetDate = new Date(Date.now() + 35 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const totalBudget = Number(params.totalAmount) || 4500;
  const projCurrency: 'USD' | 'ARS' = params.currency === 'ARS' ? 'ARS' : 'USD';

  const newProject: any = {
    id: projectId,
    projectName: params.projectTitle || 'Proyecto de Ingeniería & Transformación Digital',
    clientName: params.clientName || 'Cliente Ejecutivo',
    clientEmail: cleanEmail || 'cliente@portal.gastonbarea.com',
    company: params.companyName || 'Organización',
    serviceCategory: (params.serviceCategory as any) || 'software_architecture',
    status: 'in_progress',
    progressPercent: 20,
    startDate: today,
    estimatedDelivery: targetDate,
    stagingUrl: 'https://staging.gastonbarea.com',
    repositoryUrl: 'https://github.com/gastonbarea-ar',
    activeSprint: 'Sprint 1 · Arquitectura Base, Entorno & Modelo de Datos (Hito 1 - 40%)',
    quoteNumber: params.quoteNumber,
    milestones: [
      {
        id: `${projectId}-m1`,
        title: 'Hito 1: Inicio, Arquitectura & Aprovisionamiento Base',
        percentage: 40,
        deliverables: [
          'Blueprint de Arquitectura & Modelo de Datos',
          'Aprovisionamiento de Infraestructura, Repositorio & CI/CD',
        ],
        status: 'in_progress',
        paymentStatus: 'pending',
        amount: Math.round(totalBudget * 0.4),
        currency: projCurrency,
      },
      {
        id: `${projectId}-m2`,
        title: 'Hito 2: Desarrollo Core & Despliegue en Servidor Staging (UAT)',
        percentage: 40,
        deliverables: [
          'Módulos Funcionales en Servidor Staging con Datos Reales',
          'Pruebas de Aceptación UAT con el Equipo del Cliente',
        ],
        status: 'pending',
        paymentStatus: 'pending',
        amount: Math.round(totalBudget * 0.4),
        currency: projCurrency,
      },
      {
        id: `${projectId}-m3`,
        title: 'Hito 3: Salida a Producción (Go-Live), Capacitación & SLA',
        percentage: 20,
        deliverables: [
          'Despliegue en Dominio de Producción con SSL',
          'Capacitación Operativa y Entrega de Documentación Técnica',
        ],
        status: 'pending',
        paymentStatus: 'pending',
        amount: Math.round(totalBudget * 0.2),
        currency: projCurrency,
      },
    ],
    recentUpdates: [
      {
        id: `upd-${Date.now()}`,
        date: today,
        author: 'Gastón Barea (PMO)',
        title: 'Kick-off Oficial de Proyecto Activado (Esquema 40/40/20)',
        summary:
          'Se habilitó el tablero de seguimiento en el Portal de Clientes con los 3 hitos auditables 40% · 40% · 20% sincronizados con el CRM.',
      },
    ],
  };

  cachedClientProjects.unshift(newProject);

  // Enable hasActiveService on the contact
  cachedCrmContacts = cachedCrmContacts.map((cnt) =>
    cleanEmail && cnt.email.toLowerCase() === cleanEmail
      ? { ...cnt, hasActiveService: true, linkedProjectId: projectId }
      : cnt
  );

  if (supabase) {
    try {
      await persistCollectionStore(
        'client_projects',
        'store_client_projects',
        cachedClientProjects,
        (p: any) => ({
          id: p.id,
          client_email: p.clientEmail,
          client_name: p.clientName,
          company: p.company,
          project_data: p,
          updated_at: new Date().toISOString(),
        })
      );
      if (cleanEmail) {
        await supabase
          .from('crm_contacts')
          .update({ has_active_service: true, linked_project_id: projectId })
          .eq('email', cleanEmail);
      }
    } catch (err) {
      console.warn('[Auto Kick-off Project] Supabase sync warning:', err);
    }
  }

  // Send Kick-off Email via Resend (notificaciones@gastonbarea.com)
  sendProjectKickoffEmail({
    clientName: newProject.clientName,
    clientEmail: newProject.clientEmail,
    companyName: newProject.company,
    projectTitle: newProject.projectName,
    projectId: newProject.id,
  }).catch(() => {});

  // Send WhatsApp Kick-off notification if enabled
  const waCfg = getWhatsAppConfig();
  if (waCfg.enabled && waCfg.autoNotifyOnKickoff && (params.clientPhone || waCfg.adminNotifyPhone)) {
    dispatchWhatsAppMessage({
      toPhone: params.clientPhone || waCfg.adminNotifyPhone,
      contextType: 'kickoff_welcome',
      message: `🚀 *¡Kick-off Confirmado! Proyecto ${newProject.id}*\n\nHola ${newProject.clientName}, tu proyecto *${newProject.projectName}* ya está activo en el Portal de Clientes de *gastonbarea.com*.\n\n🔗 *Portal:* https://www.gastonbarea.com/#portal\n👤 *Usuario:* ${newProject.clientEmail}\n🔑 *Clave:* cliente2026`,
    }).catch(() => {});
  }

  return newProject;
}

// AUTOMATION 2: 1-Click Official Quote Dispatch via Resend (notificaciones@gastonbarea.com) & WhatsApp Business API
app.post('/api/crm/quotes/:id/dispatch', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  const { channels = ['email'], customSubject, customIntroMessage, clientPhone } = req.body || {};

  const qIdx = cachedQuotes.findIndex((q) => q.id === id || q.quoteNumber === id);
  if (qIdx === -1) {
    return res.status(404).json({ error: 'Presupuesto no encontrado en el CRM.' });
  }

  const quote = cachedQuotes[qIdx];
  quote.status = 'sent';
  quote.updatedAt = new Date().toISOString();
  cachedQuotes[qIdx] = quote;

  // Automatically advance linked opportunity to 'proposal_sent'
  if (quote.opportunityId) {
    const oppIdx = cachedOpportunities.findIndex((o) => o.id === quote.opportunityId);
    if (oppIdx >= 0 && cachedOpportunities[oppIdx].stage !== 'won') {
      cachedOpportunities[oppIdx].stage = 'proposal_sent';
      cachedOpportunities[oppIdx].probability = 70;
      cachedOpportunities[oppIdx].linkedQuoteId = quote.quoteNumber;
      cachedOpportunities[oppIdx].updatedAt = new Date().toISOString();
    }
  }

  if (supabase) {
    try {
      await supabase
        .from('crm_quotes')
        .update({ status: 'sent', updated_at: quote.updatedAt })
        .eq('id', quote.id);
      if (quote.opportunityId) {
        await supabase
          .from('crm_opportunities')
          .update({
            stage: 'proposal_sent',
            probability: 70,
            linked_quote_id: quote.quoteNumber,
            updated_at: new Date().toISOString(),
          })
          .eq('id', quote.opportunityId);
      }
    } catch (err) {
      console.warn('[Quote Dispatch] Supabase update warning:', err);
    }
  }

  let emailResult = null;
  let whatsappResult = null;

  if (channels.includes('email')) {
    emailResult = await sendOfficialQuoteEmail({
      quote,
      paymentConfig: cachedPaymentConfig,
      customSubject,
      customIntroMessage,
    });
  }

  if (channels.includes('whatsapp')) {
    const matchedContact = cachedCrmContacts.find(
      (c) => c.email.toLowerCase() === (quote.clientEmail || '').toLowerCase()
    );
    const phoneToUse = clientPhone || matchedContact?.phone || getWhatsAppConfig().adminNotifyPhone;
    const waMessage =
      customIntroMessage ||
      `Hola ${quote.clientName}, te comparto el *Presupuesto Oficial #${quote.quoteNumber}* para *${quote.title}* (${quote.clientCompany || 'tu organización'}).\n\n💰 *Inversión Total:* ${quote.currency} $${Number(quote.total || 0).toLocaleString()}\n⏱️ *Plazo estimado:* ${quote.timeline}\n📊 *Esquema:* Hitos auditables 40% · 40% · 20%\n\n🔗 Podés revisarlo y aprobarlo en tu Portal de Clientes: https://www.gastonbarea.com/#portal`;

    whatsappResult = await dispatchWhatsAppMessage({
      toPhone: phoneToUse,
      contextType: 'quote_dispatch',
      message: waMessage,
      metadata: { quoteId: quote.id, quoteNumber: quote.quoteNumber },
    });
  }

  return res.json({
    success: true,
    quote,
    emailResult,
    whatsappResult,
  });
});

// AUTOMATION 2.1: 1-Click Quote Approval from Client Portal or CRM (Moves Opportunity to Won & Auto-Provisions 40/40/20 Project)
const handleAcceptQuote = async (req: express.Request, res: express.Response) => {
  await hydratePortalAndStockFromSupabase();
  const { id } = req.params;
  const qIdx = cachedQuotes.findIndex((q) => q.id === id || q.quoteNumber === id);
  if (qIdx === -1) {
    return res.status(404).json({ error: 'Presupuesto no encontrado.' });
  }

  const quote = cachedQuotes[qIdx];

  // Enforce either verified Admin session or verified Client Portal owner session
  const adminToken =
    (req.headers['x-admin-token'] as string) ||
    req.headers.authorization?.replace(/^Bearer\s+/i, '');
  const isVerifiedAdmin = Boolean(resolveAdminSession(adminToken));
  if (!isVerifiedAdmin) {
    const clientSession = getClientFromRequest(req);
    if (!clientSession) {
      return res.status(401).json({ error: 'Sesión verificada requerida para aprobar el presupuesto.' });
    }
    if (
      quote.clientEmail &&
      clientSession.email.toLowerCase() !== quote.clientEmail.toLowerCase()
    ) {
      return res.status(403).json({ error: 'No tenés permisos para aprobar un presupuesto de otra cuenta.' });
    }
  }

  quote.status = 'accepted';
  quote.updatedAt = new Date().toISOString();
  cachedQuotes[qIdx] = quote;

  const oppIdx = cachedOpportunities.findIndex(
    (o) =>
      (quote.opportunityId && o.id === quote.opportunityId) ||
      o.linkedQuoteId === quote.quoteNumber ||
      (quote.clientEmail && o.clientEmail.toLowerCase() === quote.clientEmail.toLowerCase())
  );
  if (oppIdx >= 0) {
    cachedOpportunities[oppIdx].stage = 'won';
    cachedOpportunities[oppIdx].probability = 100;
    cachedOpportunities[oppIdx].updatedAt = new Date().toISOString();
  }

  const kickoffProject = await autoProvisionKickoffProject({
    clientName: quote.clientName,
    clientEmail: quote.clientEmail,
    companyName: quote.clientCompany,
    projectTitle: quote.title,
    serviceCategory: quote.serviceCategory,
    totalAmount: quote.total,
    currency: quote.currency,
    quoteNumber: quote.quoteNumber,
  });

  if (supabase) {
    try {
      await supabase
        .from('crm_quotes')
        .update({ status: 'accepted', updated_at: quote.updatedAt })
        .eq('id', quote.id);
      if (oppIdx >= 0) {
        await supabase
          .from('crm_opportunities')
          .update({
            stage: 'won',
            probability: 100,
            updated_at: new Date().toISOString(),
          })
          .eq('id', cachedOpportunities[oppIdx].id);
      }
    } catch (err) {
      console.warn('[Quote Accept] Supabase warning:', err);
    }
  }

  return res.json({
    success: true,
    quote,
    project: kickoffProject,
    opportunity: oppIdx >= 0 ? cachedOpportunities[oppIdx] : null,
  });
};

app.post('/api/crm/quotes/:id/accept', requireAdminAuth, handleAcceptQuote);
app.post('/api/client/quotes/:id/accept', handleAcceptQuote);

// AUTOMATION 2.2: Client Reports Milestone Payment / Receipt from Portal -> Syncs to CRM Payments
app.post('/api/client/projects/:projectId/milestones/:milestoneId/report-payment', async (req, res) => {
  await hydratePortalAndStockFromSupabase();
  const { projectId, milestoneId } = req.params;
  const { method = 'transfer', transactionRef = '', notes = '' } = req.body || {};

  const projIdx = cachedClientProjects.findIndex((p) => p.id === projectId);
  if (projIdx === -1) {
    return res.status(404).json({ error: 'Proyecto no encontrado en el Portal.' });
  }

  const project = cachedClientProjects[projIdx];

  // Enforce either verified Admin session or verified Client Portal owner session
  const adminToken =
    (req.headers['x-admin-token'] as string) ||
    req.headers.authorization?.replace(/^Bearer\s+/i, '');
  const isVerifiedAdmin = Boolean(resolveAdminSession(adminToken));
  if (!isVerifiedAdmin) {
    const clientSession = getClientFromRequest(req);
    if (!clientSession) {
      return res.status(401).json({ error: 'Sesión verificada requerida para informar un pago.' });
    }
    if (
      project.clientEmail &&
      clientSession.email.toLowerCase() !== project.clientEmail.toLowerCase()
    ) {
      return res.status(403).json({ error: 'No tenés permisos sobre este proyecto.' });
    }
  }

  const milestoneIdx = (project.milestones || []).findIndex((m: any) => m.id === milestoneId);
  if (milestoneIdx === -1) {
    return res.status(404).json({ error: 'Hito no encontrado en el proyecto.' });
  }

  const milestone = project.milestones[milestoneIdx];
  const cleanRef = String(transactionRef || '').trim() || `REF-${Date.now().toString().slice(-6)}`;
  const today = new Date().toISOString().split('T')[0];

  const newPayment = {
    id: `pay-${Date.now()}`,
    quoteId: project.quoteNumber || undefined,
    clientName: `${project.clientName} (${project.company})`,
    amount: milestone.amount || 0,
    currency: milestone.currency || 'USD',
    method: (['mercadopago', 'stripe', 'transfer', 'crypto'].includes(method) ? method : 'transfer') as any,
    status: 'pending' as const,
    transactionRef: cleanRef,
    notes: `[Portal Clientes] ${milestone.title} (${milestone.percentage}%). ${notes || ''}`.trim(),
    createdAt: new Date().toISOString(),
  };

  cachedPayments.unshift(newPayment);

  project.recentUpdates = [
    {
      id: `upd-${Date.now()}`,
      date: today,
      title: `Aviso de Pago Informado: ${milestone.title}`,
      summary: `El cliente informó el comprobante ${cleanRef} (${milestone.currency} $${Number(
        milestone.amount || 0
      ).toLocaleString()} vía ${method.toUpperCase()}). Pendiente de conciliación en CRM.`,
      author: project.clientName || 'Cliente Portal',
    },
    ...(project.recentUpdates || []),
  ];

  cachedClientProjects[projIdx] = project;

  if (supabase) {
    try {
      await supabase.from('crm_payments').upsert({
        id: newPayment.id,
        quote_id: newPayment.quoteId || null,
        client_name: newPayment.clientName,
        amount: newPayment.amount,
        currency: newPayment.currency,
        method: newPayment.method,
        status: newPayment.status,
        transaction_ref: newPayment.transactionRef,
        notes: newPayment.notes,
        created_at: newPayment.createdAt,
      });
      await persistCollectionStore(
        'client_projects',
        'store_client_projects',
        cachedClientProjects,
        (p: any) => ({
          id: p.id,
          client_email: p.clientEmail,
          client_name: p.clientName,
          company: p.company,
          project_data: p,
          updated_at: new Date().toISOString(),
        })
      );
    } catch (err) {
      console.warn('[Report Milestone Payment] Supabase sync warning:', err);
    }
  }

  return res.json({
    success: true,
    payment: newPayment,
    project,
  });
});

// AUTOMATION 4: AI Quote Scope & Items Generator (Gemini + Deterministic Fallback)
app.post('/api/crm/ai-generate-quote', requireAdminAuth, async (req, res) => {
  const { promptContext, serviceCategory = 'software_architecture', currency = 'USD', companyName = '' } =
    req.body || {};
  const cleanContext = (promptContext || '').trim() || 'Implementación de plataforma tecnológica y arquitectura escalable';

  if (ai) {
    try {
      const response = await ai.models.generateContent({
        model: 'gemini-3-flash-preview',
        contents: `Genera un presupuesto técnico formal de consultoría y desarrollo para el cliente "${companyName || 'Corporativo'}" basado en este requerimiento:
"${cleanContext}"
Categoría: ${serviceCategory}. Moneda: ${currency}.
Devuelve entre 3 y 4 ítems de ingeniería concretos con descripción ejecutiva, entregable auditable, horas estimadas y precio unitario acorde al mercado B2B.`,
        config: {
          systemInstruction: GASTON_DIGITAL_TWIN_SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              suggestedTitle: { type: Type.STRING },
              suggestedTimeline: { type: Type.STRING },
              items: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    description: { type: Type.STRING },
                    deliverable: { type: Type.STRING },
                    hours: { type: Type.NUMBER },
                    unitPrice: { type: Type.NUMBER },
                    quantity: { type: Type.NUMBER },
                  },
                  required: ['description', 'deliverable', 'hours', 'unitPrice', 'quantity'],
                },
              },
            },
            required: ['suggestedTitle', 'suggestedTimeline', 'items'],
          },
        },
      });

      if (response.text) {
        const parsed = JSON.parse(response.text);
        return res.json({
          success: true,
          isAiGenerated: true,
          aiEngine: 'gemini',
          ...parsed,
        });
      }
    } catch (err) {
      console.warn('[AI Quote Generator] Gemini error, trying Groq failover:', err);
    }
  }

  if (process.env.GROQ_API_KEY) {
    const groqQuoteJson = await callGroqCloudLpu({
      systemPrompt:
        GASTON_DIGITAL_TWIN_SYSTEM_INSTRUCTION +
        '\nDevolvé un JSON con suggestedTitle (string), suggestedTimeline (string) e items ({description, deliverable, hours, unitPrice, quantity}[]).',
      userPrompt: `Cliente: "${companyName || 'Corporativo'}". Requerimiento: "${cleanContext}". Categoría: ${serviceCategory}. Moneda: ${currency}.`,
      jsonMode: true,
      maxTokens: 700,
    });
    if (groqQuoteJson) {
      try {
        const parsedGroq = JSON.parse(groqQuoteJson);
        if (Array.isArray(parsedGroq.items) && parsedGroq.items.length > 0) {
          return res.json({
            success: true,
            isAiGenerated: true,
            aiEngine: 'groq',
            ...parsedGroq,
          });
        }
      } catch {
        // fallback below
      }
    }
  }

  // Deterministic high-precision fallback based on custom solution blueprint
  const bp = buildCustomSolutionBlueprint(cleanContext);
  const generatedItems = bp.tailoredServices.map((srv, idx) => ({
    description: `${srv.code}. ${srv.title}`,
    deliverable: `${srv.deliverable} (${srv.technicalApproach})`,
    hours: idx === 0 ? 28 : idx === 1 ? 32 : 20,
    unitPrice: currency === 'ARS' ? (idx === 0 ? 1400000 : 1200000) : idx === 0 ? 1450 : idx === 1 ? 1650 : 950,
    quantity: 1,
  }));

  return res.json({
    success: true,
    isAiGenerated: false,
    suggestedTitle: bp.solutionTitle,
    suggestedTimeline: bp.estimatedTimeline,
    items: generatedItems,
  });
});

// ==========================================
// WHATSAPP BUSINESS API & WEBHOOK ENDPOINTS
// ==========================================

app.get('/api/admin/whatsapp/config', requireAdminAuth, async (_req, res) => {
  if (supabase) {
    try {
      const { data } = await supabase
        .from('crm_settings')
        .select('config')
        .eq('id', 'whatsapp_business')
        .maybeSingle();
      if (data?.config) {
        setRuntimeWhatsAppConfig(data.config);
      }
    } catch {
      // Ignore if not yet stored
    }
  }
  return res.json({
    success: true,
    status: getWhatsAppPublicStatus(),
    config: getWhatsAppConfig(),
  });
});

app.put('/api/admin/whatsapp/config', requireAdminAuth, async (req, res) => {
  const newCfg = req.body?.config || req.body || {};
  setRuntimeWhatsAppConfig(newCfg);

  if (supabase) {
    try {
      await supabase.from('crm_settings').upsert({
        id: 'whatsapp_business',
        config: getWhatsAppConfig(),
        updated_at: new Date().toISOString(),
      });
    } catch (err) {
      console.error('Error saving whatsapp_business config to Supabase:', err);
    }
  }

  return res.json({
    success: true,
    status: getWhatsAppPublicStatus(),
    config: getWhatsAppConfig(),
  });
});

app.post('/api/admin/whatsapp/send', requireAdminAuth, async (req, res) => {
  const { toPhone, message, contextType } = req.body || {};
  const result = await dispatchWhatsAppMessage({
    toPhone: toPhone || getWhatsAppConfig().adminNotifyPhone,
    message:
      message ||
      '✅ Prueba de Integración WhatsApp Business · gastonbarea.com (CRM & Automatización Ejecutiva Operativa).',
    contextType: contextType || 'test_message',
  });
  return res.json(result);
});

// Meta WhatsApp Cloud API Webhook Verification (GET)
app.get('/api/webhooks/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  const expectedToken = getWhatsAppConfig().metaVerifyToken || 'gastonbarea_wa_verify_2026';
  if (mode === 'subscribe' && token === expectedToken) {
    return res.status(200).send(challenge);
  }
  return res.status(403).json({ error: 'Token de verificación de WhatsApp inválido' });
});

// In-memory fast deduplication cache for WhatsApp webhooks (complemented by atomic Supabase lock)
const recentWhatsAppWebhookKeys = new Map<string, number>();

function pruneWhatsAppDedupCache(nowMs: number) {
  if (recentWhatsAppWebhookKeys.size > 400) {
    for (const [key, ts] of recentWhatsAppWebhookKeys.entries()) {
      if (nowMs - ts > 10 * 60 * 1000) recentWhatsAppWebhookKeys.delete(key);
    }
  }
}

function formatTextForWhatsApp(raw: string): string {
  return (raw || '')
    .replace(/\*\*([^*]+)\*\*/g, '*$1*')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Meta WhatsApp Cloud API & Evolution API v2 Inbound Autonomous Webhook (POST)
app.post('/api/webhooks/whatsapp', async (req, res) => {
  try {
    const body = req.body || {};

    // 1. Strict Evolution API v2 event filter: only process inbound message upserts
    if (body?.event) {
      const normalizedEvent = String(body.event).toLowerCase().replace(/_/g, '.');
      if (normalizedEvent !== 'messages.upsert') {
        return res.status(200).json({ received: true, ignored: `event:${normalizedEvent}` });
      }
    }

    // 2. Ignore outbound echoes sent by our own WhatsApp instance
    if (body?.data?.key?.fromMe === true || body?.fromMe === true) {
      return res.status(200).json({ received: true, ignored: 'fromMe' });
    }

    // 3. Ignore group chats, status broadcasts, and WhatsApp channels
    const rawRemoteJid = String(body?.data?.key?.remoteJid || '');
    const rawRemoteJidAlt = String(body?.data?.key?.remoteJidAlt || '');
    if (
      rawRemoteJid.endsWith('@g.us') ||
      rawRemoteJid === 'status@broadcast' ||
      rawRemoteJid.endsWith('@broadcast') ||
      rawRemoteJid.endsWith('@newsletter')
    ) {
      return res.status(200).json({ received: true, ignored: 'non_individual_chat' });
    }

    // Extract sender phone, name, text, and optional voice note from Meta Cloud API or Evolution API v2
    const metaEntry = body?.entry?.[0]?.changes?.[0]?.value;
    const metaMsg = metaEntry?.messages?.[0];
    const metaContact = metaEntry?.contacts?.[0];

    const resolvedJid =
      rawRemoteJid.endsWith('@lid') && rawRemoteJidAlt ? rawRemoteJidAlt : rawRemoteJid;

    const senderPhone = normalizePhoneE164(
      metaMsg?.from ||
        resolvedJid.replace(/@s\.whatsapp\.net$/i, '').replace(/@c\.us$/i, '') ||
        body?.from ||
        ''
    );

    // Prevent self-reply loops against our own WhatsApp Business number
    const ownBusinessPhone = getWhatsAppConfig().businessPhone;
    if (ownBusinessPhone && senderPhone && senderPhone === ownBusinessPhone) {
      return res.status(200).json({ received: true, ignored: 'self_number' });
    }

    const senderName =
      metaContact?.profile?.name ||
      body?.data?.pushName ||
      body?.senderName ||
      'Contacto WhatsApp';
    const messageText = String(
      metaMsg?.text?.body ||
        body?.data?.message?.conversation ||
        body?.data?.message?.extendedTextMessage?.text ||
        body?.text ||
        ''
    ).trim();

    // Only extract audio base64 when an actual audio/voice payload is present (never for images/stickers)
    const hasAudioMessage = Boolean(
      body?.audioBase64 ||
        body?.data?.message?.audioMessage ||
        String(body?.audioMimeType || '').startsWith('audio/')
    );
    const audioBase64 = hasAudioMessage
      ? body?.audioBase64 ||
        body?.data?.message?.audioMessage?.base64 ||
        body?.data?.message?.base64 ||
        undefined
      : undefined;
    const audioMimeType =
      body?.audioMimeType ||
      body?.data?.message?.audioMessage?.mimetype ||
      'audio/ogg';

    if (!senderPhone || (!messageText && !audioBase64)) {
      return res.status(200).json({ received: true, ignored: 'empty_payload' });
    }

    // 4. Dual-layer Idempotency / Deduplication Lock (prevents duplicate replies from Evolution retries,
    // double webhooks, or concurrent Vercel Serverless cold starts)
    const incomingMessageId = String(
      metaMsg?.id || body?.data?.key?.id || body?.messageId || ''
    ).trim();
    const nowMs = Date.now();
    pruneWhatsAppDedupCache(nowMs);

    const textFingerprint = `${senderPhone}:${(messageText || '[audio]').toLowerCase().slice(0, 120)}`;
    if (incomingMessageId) {
      const seenAt = recentWhatsAppWebhookKeys.get(`id:${incomingMessageId}`);
      if (seenAt && nowMs - seenAt < 10 * 60 * 1000) {
        return res.status(200).json({ received: true, ignored: 'duplicate_message_id_mem' });
      }
      recentWhatsAppWebhookKeys.set(`id:${incomingMessageId}`, nowMs);
    }
    const recentSameTextAt = recentWhatsAppWebhookKeys.get(`fp:${textFingerprint}`);
    if (recentSameTextAt && nowMs - recentSameTextAt < 20 * 1000) {
      return res.status(200).json({ received: true, ignored: 'duplicate_burst_mem' });
    }
    recentWhatsAppWebhookKeys.set(`fp:${textFingerprint}`, nowMs);

    const nowIso = new Date().toISOString();

    // Atomic distributed lock in Supabase Postgres (PRIMARY KEY constraint on crm_settings.id)
    if (supabase && incomingMessageId) {
      const lockId = `wa_dedup_${incomingMessageId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)}`;
      const { error: lockError } = await supabase.from('crm_settings').insert({
        id: lockId,
        config: { senderPhone, createdAt: nowIso },
        updated_at: nowIso,
      });
      if (lockError) {
        if (lockError.code === '23505' || String(lockError.message || '').toLowerCase().includes('duplicate')) {
          return res.status(200).json({ received: true, ignored: 'duplicate_message_id_db' });
        }
        console.warn('[WhatsApp Webhook] Dedup lock warning:', lockError.message);
      } else {
        // Opportunistically prune expired dedup locks (>24h) so crm_settings stays compact
        const cutoffIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
        void supabase
          .from('crm_settings')
          .delete()
          .like('id', 'wa_dedup_%')
          .lt('updated_at', cutoffIso)
          .then(() => {});
      }
    }

    await hydratePortalAndStockFromSupabase();

    let conversation = cachedAgentConversations.find(
      (c) => c.channel === 'whatsapp' && c.externalId === senderPhone
    );

    // Secondary persistent check against conversation history (catches retries without message ID)
    if (conversation) {
      if (incomingMessageId && conversation.messages.some((m) => m.id === `wa-in-${incomingMessageId}`)) {
        return res.status(200).json({ received: true, ignored: 'duplicate_in_history' });
      }
      const lastUserMsg = [...conversation.messages].reverse().find((m) => m.role === 'user');
      if (
        lastUserMsg &&
        messageText &&
        lastUserMsg.content.trim().toLowerCase() === messageText.toLowerCase() &&
        nowMs - new Date(lastUserMsg.timestamp).getTime() < 20 * 1000
      ) {
        return res.status(200).json({ received: true, ignored: 'duplicate_recent_text' });
      }
    }

    const decision = await processInboundAutonomousMessage({
      channel: 'whatsapp',
      externalId: senderPhone,
      senderName,
      senderPhone,
      messageText,
      audioBase64,
      audioMimeType,
      config: cachedAutopilotConfig,
      existingConversation: conversation,
      store: {
        opportunities: cachedOpportunities,
        contacts: cachedCrmContacts,
        quotes: cachedQuotes,
        projects: cachedClientProjects,
        bookings: cachedClientBookings,
        tickets: cachedSupportTickets,
        serviceStock: cachedServiceStock,
      },
      aiClient: ai,
      groqApiKey: process.env.GROQ_API_KEY,
    });

    const resolvedText = decision.transcript || messageText;

    // 1. Auto-provision CRM Lead / Contact
    await autoProvisionCrmFromWebLead({
      source: 'whatsapp_inbound',
      clientName: senderName,
      clientEmail: `${senderPhone}@whatsapp.gastonbarea.com`,
      clientPhone: senderPhone,
      companyName: conversation?.companyName || '',
      title: `WhatsApp ARN: ${resolvedText.slice(0, 48)}`,
      notes: `Mensaje WhatsApp (+${senderPhone})${decision.transcript ? ' [Audio transcrito]' : ''}:\n${resolvedText}`,
      rawTextForCategory: resolvedText,
    });

    // 2. Persist Auto-Quote if deterministically generated from Stock ARN
    if (decision.autoQuote) {
      cachedQuotes.unshift(decision.autoQuote);
    }

    // 3. Upsert Conversation Memory
    if (!conversation) {
      conversation = {
        id: `conv-wa-${senderPhone}`,
        channel: 'whatsapp',
        externalId: senderPhone,
        clientName: senderName,
        clientPhone: senderPhone,
        clientEmail: `${senderPhone}@whatsapp.gastonbarea.com`,
        stage: decision.nextStage,
        employeeCount: decision.detectedEmployeeCount,
        matchedStockCode: decision.matchedStock?.code,
        matchedStockName: decision.matchedStock?.name,
        quoteId: decision.autoQuote?.quoteNumber,
        messages: [],
        lastMessageAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      cachedAgentConversations.unshift(conversation);
    } else {
      conversation.stage = decision.nextStage;
      if (decision.detectedEmployeeCount) conversation.employeeCount = decision.detectedEmployeeCount;
      if (decision.matchedStock) {
        conversation.matchedStockCode = decision.matchedStock.code;
        conversation.matchedStockName = decision.matchedStock.name;
      }
      if (decision.autoQuote) conversation.quoteId = decision.autoQuote.quoteNumber;
      conversation.lastMessageAt = nowIso;
      conversation.updatedAt = nowIso;
    }

    conversation.messages.push({
      id: incomingMessageId ? `wa-in-${incomingMessageId}` : `m-in-${Date.now()}`,
      role: 'user',
      content: resolvedText,
      mediaType: decision.transcript ? 'audio' : 'text',
      transcript: decision.transcript,
      timestamp: nowIso,
    });

    // 4. Dispatch Autonomous Reply via Evolution API / Meta Cloud API if allowed by Kill-Switch
    let dispatchResult: any = null;
    const formattedReply = decision.replyText ? formatTextForWhatsApp(decision.replyText) : '';
    if (decision.shouldDispatchReply && formattedReply) {
      conversation.messages.push({
        id: incomingMessageId ? `wa-out-${incomingMessageId}` : `m-out-${Date.now() + 1}`,
        role: 'agent',
        content: formattedReply,
        mediaType: 'text',
        timestamp: new Date().toISOString(),
      });
      dispatchResult = await dispatchWhatsAppMessage({
        toPhone: senderPhone,
        recipientName: senderName,
        message: formattedReply,
        contextType: 'autonomous_agent_reply',
      }).catch((err) => ({ success: false, error: err?.message }));
    }

    // 5. Record VIP Escalation ONLY if required (<10% of traffic or draft mode)
    let createdEscalation: VipEscalationItem | null = null;
    if (decision.vipEscalation) {
      createdEscalation = {
        ...decision.vipEscalation,
        id: `esc-${Date.now()}`,
        conversationId: conversation.id,
        status: 'open',
        createdAt: nowIso,
      };
      cachedAgentEscalations.unshift(createdEscalation);

      // Optional VIP push to Gastón's dedicated VIP WhatsApp number ONLY for true VIP/Critical events
      if (
        createdEscalation.severity !== 'draft' &&
        cachedAutopilotConfig.vipNotificationPhone
      ) {
        await dispatchWhatsAppMessage({
          toPhone: cachedAutopilotConfig.vipNotificationPhone,
          recipientName: 'Gastón Barea (VIP)',
          message: `🔔 [ESCALACIÓN VIP ARN]\n${createdEscalation.title}\n${createdEscalation.summary}\nAcción sugerida: ${createdEscalation.suggestedAction}`,
          contextType: 'vip_escalation',
        }).catch(() => {});
      }
    }

    // 6. Log activity for real metrics
    cachedAgentActivityLogs.unshift({
      ...decision.activityLog,
      id: `log-${Date.now()}`,
      createdAt: nowIso,
    });

    await persistAutopilotStores();

    return res.status(200).json({
      received: true,
      mode: cachedAutopilotConfig.channels.whatsapp,
      providerUsed: decision.llmProviderUsed,
      repliedAutonomously: decision.shouldDispatchReply,
      replyText: decision.shouldDispatchReply ? decision.replyText : undefined,
      vipEscalated: Boolean(createdEscalation),
      quoteNumber: decision.autoQuote?.quoteNumber || null,
      dispatchResult,
    });
  } catch (err: any) {
    console.error('[WhatsApp Webhook] Error:', err);
    return res.status(200).json({ received: true, error: err?.message });
  }
});

// ==========================================
// CLIENT PORTAL API ENDPOINTS
// ==========================================

// Helper to authenticate client requests (In-Memory + Stateless HMAC-Signed Vercel Serverless Tokens)
function getClientFromRequest(req: express.Request) {
  const token =
    (req.headers['x-client-token'] as string) ||
    req.headers.authorization?.replace(/^Bearer\s+/i, '');

  if (token && activeClientSessions.has(token)) {
    const session = activeClientSessions.get(token)!;
    if (Date.now() < session.expiresAt) {
      const matchedContact = cachedCrmContacts.find(
        (c) => c.email.toLowerCase() === (session.email || '').toLowerCase()
      );
      if (matchedContact && matchedContact.portalAccessStatus === 'revoked') {
        activeClientSessions.delete(token);
        return null;
      }
      return session;
    } else {
      activeClientSessions.delete(token);
    }
  }

  // Stateless HMAC-signed client token verification (survives Vercel Serverless cold starts)
  const verified = verifySignedClientToken(token);
  if (verified) {
    const normalizedEmail = verified.email;
    const matchedContact = cachedCrmContacts.find(
      (c) => c.email.toLowerCase() === normalizedEmail
    );
    if (matchedContact && matchedContact.portalAccessStatus === 'revoked') {
      return null;
    }

    const matchProj = cachedClientProjects.find(
      (p) =>
        (matchedContact?.linkedProjectId && p.id === matchedContact.linkedProjectId) ||
        p.clientEmail.toLowerCase() === normalizedEmail
    );

    const rebuiltSession = {
      id: matchedContact?.id,
      email: normalizedEmail,
      username: matchedContact?.username || normalizedEmail.split('@')[0],
      name: matchedContact?.fullName || matchProj?.clientName || 'Usuario Registrado',
      company:
        matchedContact?.companyName ||
        matchProj?.company ||
        (matchedContact?.contactType === 'individual' ? 'Contacto Individual' : 'Organización'),
      companyId: matchedContact?.companyId,
      role: matchedContact?.roleTitle || 'Usuario Registrado',
      contactType: matchedContact?.contactType || (matchProj ? ('corporate_member' as const) : ('individual' as const)),
      hasActiveService: matchedContact ? matchedContact.hasActiveService : Boolean(matchProj),
      linkedProjectId: matchedContact?.linkedProjectId || matchProj?.id,
      expiresAt: verified.expiresAt,
    };

    if (token) {
      activeClientSessions.set(token, rebuiltSession);
    }
    return rebuiltSession;
  }

  return null;
}

// 0. Client Auth: Direct Login with Username/Email + Password
app.post('/api/client/auth/login', async (req, res) => {
  const { usernameOrEmail, email, username, password } = req.body || {};
  const identifier = (usernameOrEmail || email || username || '').toLowerCase().trim();
  const cleanPassword = (password || '').trim();

  if (!identifier || !cleanPassword) {
    return res.status(400).json({
      success: false,
      error: 'Ingresa tu usuario (o correo electrónico) y contraseña.',
    });
  }

  if (supabase) {
    try {
      await ensureSupabaseSeeded();
      const { data: cnts } = await supabase.from('crm_contacts').select('*');
      if (cnts && cnts.length > 0) {
        cachedCrmContacts = cnts.map((c: any) => ({
          id: c.id,
          fullName: c.full_name,
          email: c.email,
          username: c.username,
          password: c.password || 'cliente2026',
          phone: c.phone,
          roleTitle: c.role_title,
          contactType: c.contact_type || 'individual',
          companyId: c.company_id,
          companyName: c.company_name,
          portalAccessStatus: c.portal_access_status || 'active',
          hasActiveService: Boolean(c.has_active_service),
          linkedProjectId: c.linked_project_id,
          notes: c.notes,
          createdAt: c.created_at,
          updatedAt: c.updated_at,
        }));
      }
    } catch (err) {
      console.warn('Client login Supabase contacts sync fallback:', err);
    }
  }

  // Match against CRM Contacts (which includes all corporate & individual portal users)
  const matchedContact = cachedCrmContacts.find(
    (c) => c.username.toLowerCase() === identifier || c.email.toLowerCase() === identifier
  );

  if (matchedContact && matchedContact.portalAccessStatus === 'revoked') {
    return res.status(403).json({
      success: false,
      error:
        'Tu cuenta de usuario en el Portal de Clientes se encuentra suspendida temporalmente. Contactá a administración para habilitar el acceso.',
    });
  }

  // Also check static CLIENT_ACCOUNTS fallback
  const matchedAccount = CLIENT_ACCOUNTS.find(
    (acc) => acc.username.toLowerCase() === identifier || acc.email.toLowerCase() === identifier
  );

  const isPasswordValid =
    (matchedContact && verifyPassword(cleanPassword, matchedContact.password)) ||
    (!matchedContact && matchedAccount && verifyPassword(cleanPassword, matchedAccount.password));

  if (!isPasswordValid) {
    return res.status(401).json({
      success: false,
      error: 'Usuario o contraseña inválidos. Verifica tus credenciales de acceso al portal.',
    });
  }

  // Transparently upgrade legacy plaintext password to scrypt hash on successful login
  if (matchedContact && matchedContact.password && !matchedContact.password.startsWith('scrypt$')) {
    const upgradedHash = hashPassword(cleanPassword);
    matchedContact.password = upgradedHash;
    if (supabase) {
      void (async () => {
        try {
          await supabase
            .from('crm_contacts')
            .update({ password: upgradedHash, updated_at: new Date().toISOString() })
            .eq('id', matchedContact.id);
        } catch {
          // non-blocking
        }
      })();
    }
  }

  const resolvedEmail = matchedContact
    ? matchedContact.email.toLowerCase()
    : matchedAccount!.email.toLowerCase();

  const existingProject = cachedClientProjects.find(
    (p) =>
      (matchedContact?.linkedProjectId && p.id === matchedContact.linkedProjectId) ||
      p.clientEmail.toLowerCase() === resolvedEmail
  );

  const clientToken = issueSignedClientToken(resolvedEmail);
  const session = {
    id: matchedContact?.id || matchedAccount?.id,
    email: resolvedEmail,
    username: matchedContact?.username || matchedAccount?.username || resolvedEmail.split('@')[0],
    name: matchedContact?.fullName || matchedAccount?.name || existingProject?.clientName || 'Usuario del Portal',
    company:
      matchedContact?.companyName ||
      matchedAccount?.company ||
      existingProject?.company ||
      (matchedContact?.contactType === 'individual' ? 'Contacto Individual' : 'Organización'),
    companyId: matchedContact?.companyId || matchedAccount?.companyId,
    role: matchedContact?.roleTitle || matchedAccount?.role || 'Usuario Registrado',
    contactType: matchedContact?.contactType || matchedAccount?.contactType || 'corporate_member',
    hasActiveService:
      matchedContact !== undefined ? matchedContact.hasActiveService : Boolean(existingProject),
    linkedProjectId: matchedContact?.linkedProjectId || existingProject?.id,
    expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
  };

  activeClientSessions.set(clientToken, session);

  return res.json({
    success: true,
    token: clientToken,
    client: session,
  });
});

// 0.1 Client Auth: Open Registration (Corporate Member or Individual Contact — No active service required)
app.post('/api/client/auth/register', async (req, res) => {
  const {
    fullName,
    email,
    username,
    password,
    phone,
    contactType = 'individual',
    companyName,
    companyTaxId,
    companyIndustry,
    roleTitle,
  } = req.body || {};

  const cleanName = (fullName || '').trim();
  const cleanEmail = (email || '').trim().toLowerCase();
  const cleanPassword = (password || '').trim();

  if (!cleanName || !cleanEmail || !cleanEmail.includes('@')) {
    return res.status(400).json({
      success: false,
      error: 'Por favor completá tu nombre completo y un correo electrónico válido.',
    });
  }

  if (cleanPassword.length < 6) {
    return res.status(400).json({
      success: false,
      error: 'Definí una contraseña de al menos 6 caracteres para proteger tu cuenta.',
    });
  }

  const cleanUsername =
    (username ? String(username).trim().toLowerCase() : cleanEmail.split('@')[0]).replace(
      /[^a-z0-9._-]/g,
      ''
    ) || `user.${Date.now().toString().slice(-4)}`;

  // Check if email or username already exists
  const existingContact = cachedCrmContacts.find(
    (c) => c.email.toLowerCase() === cleanEmail || c.username.toLowerCase() === cleanUsername
  );

  if (existingContact) {
    return res.status(409).json({
      success: false,
      error: 'Ya existe un usuario registrado con ese correo o nombre de usuario. Podés iniciar sesión directamente.',
    });
  }

  let resolvedCompanyId: string | undefined = undefined;
  let resolvedCompanyName: string | undefined = undefined;
  let linkedProjectId: string | undefined = undefined;
  let hasActiveService = false;

  if (contactType === 'corporate_member' && companyName && String(companyName).trim()) {
    const cleanComp = String(companyName).trim();
    const matchedComp = cachedCrmCompanies.find(
      (c) =>
        c.name.toLowerCase() === cleanComp.toLowerCase() ||
        (companyTaxId && c.taxId && c.taxId === companyTaxId)
    );

    if (matchedComp) {
      resolvedCompanyId = matchedComp.id;
      resolvedCompanyName = matchedComp.name;
      // Check if this corporation already has an active project
      const corpProject = cachedClientProjects.find(
        (p) => p.company.toLowerCase() === matchedComp.name.toLowerCase()
      );
      if (corpProject) {
        linkedProjectId = corpProject.id;
        hasActiveService = true;
      }
    } else {
      const newComp = {
        id: `cmp-${Date.now()}`,
        name: cleanComp,
        taxId: companyTaxId || '',
        industry: companyIndustry || 'Empresa / Corporación',
        phone: phone || '',
        email: cleanEmail,
        location: 'Argentina',
        tier: 'pyme' as const,
        notes: 'Empresa registrada desde el Portal Clientes.',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      cachedCrmCompanies.unshift(newComp);
      resolvedCompanyId = newComp.id;
      resolvedCompanyName = newComp.name;

      if (supabase) {
        try {
          await supabase.from('crm_companies').upsert({
            id: newComp.id,
            name: newComp.name,
            tax_id: newComp.taxId || null,
            industry: newComp.industry,
            phone: newComp.phone || null,
            email: newComp.email || null,
            location: newComp.location,
            tier: newComp.tier,
            notes: newComp.notes,
            created_at: newComp.createdAt,
            updated_at: newComp.updatedAt,
          });
        } catch (err) {
          console.error('Error saving registered company to Supabase:', err);
        }
      }
    }
  }

  const newContact = {
    id: `cnt-${Date.now()}`,
    fullName: cleanName,
    email: cleanEmail,
    username: cleanUsername,
    password: hashPassword(cleanPassword),
    phone: phone || '',
    roleTitle:
      roleTitle ||
      (contactType === 'corporate_member' ? 'Representante Corporativo' : 'Contacto Individual'),
    contactType:
      contactType === 'corporate_member' && resolvedCompanyId
        ? ('corporate_member' as const)
        : ('individual' as const),
    companyId: resolvedCompanyId,
    companyName: resolvedCompanyName,
    portalAccessStatus: 'active' as const,
    hasActiveService,
    linkedProjectId,
    notes: 'Registrado directamente en el Portal Clientes.',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  cachedCrmContacts.unshift(newContact);

  if (supabase) {
    try {
      await supabase.from('crm_contacts').upsert({
        id: newContact.id,
        full_name: newContact.fullName,
        email: newContact.email,
        username: newContact.username,
        password: newContact.password,
        phone: newContact.phone || null,
        role_title: newContact.roleTitle,
        contact_type: newContact.contactType,
        company_id: newContact.companyId || null,
        company_name: newContact.companyName || null,
        portal_access_status: newContact.portalAccessStatus,
        has_active_service: newContact.hasActiveService,
        linked_project_id: newContact.linkedProjectId || null,
        notes: newContact.notes,
        created_at: newContact.createdAt,
        updated_at: newContact.updatedAt,
      });
    } catch (err) {
      console.error('Error saving registered contact to Supabase:', err);
    }
  }

  const clientToken = issueSignedClientToken(newContact.email);
  const session = {
    id: newContact.id,
    email: newContact.email,
    username: newContact.username,
    name: newContact.fullName,
    company:
      newContact.companyName ||
      (newContact.contactType === 'individual' ? 'Contacto Individual' : 'Organización'),
    companyId: newContact.companyId,
    role: newContact.roleTitle,
    contactType: newContact.contactType,
    hasActiveService: newContact.hasActiveService,
    linkedProjectId: newContact.linkedProjectId,
    expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
  };

  activeClientSessions.set(clientToken, session);

  const { password: _omittedPassword, ...safeContact } = newContact;

  return res.json({
    success: true,
    token: clientToken,
    client: session,
    contact: safeContact,
  });
});

// 1. Client Auth: Request 6-digit access code
app.post('/api/client/auth/request-code', (req, res) => {
  const { email } = req.body || {};
  if (!email || !email.includes('@')) {
    return res.status(400).json({ success: false, error: 'Ingresa un correo electrónico válido.' });
  }

  const normalizedEmail = email.toLowerCase().trim();
  const code = Math.floor(100000 + Math.random() * 900000).toString();
  const expiresAt = Date.now() + 15 * 60 * 1000;

  activeClientOtpCodes.set(normalizedEmail, { code, expiresAt });
  console.log(`[Client Portal 2FA] Código generado para cliente ${normalizedEmail}: ${code}`);

  // Ensure the email is registered in CRM Contacts (without forcing a paid project)
  const existingContact = cachedCrmContacts.find((c) => c.email.toLowerCase() === normalizedEmail);
  if (!existingContact) {
    cachedCrmContacts.unshift({
      id: `cnt-${Date.now()}`,
      fullName: normalizedEmail.split('@')[0],
      email: normalizedEmail,
      username: normalizedEmail.split('@')[0],
      password: 'cliente2026',
      roleTitle: 'Usuario Registrado',
      contactType: 'individual',
      portalAccessStatus: 'active',
      hasActiveService: false,
      notes: 'Registrado mediante acceso OTP en Portal Clientes.',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }

  return res.json({
    success: true,
    maskedEmail: maskEmail(normalizedEmail),
    codeHint: code,
    message: `Código de acceso verificado enviado a ${maskEmail(normalizedEmail)}`,
  });
});

// 2. Client Auth: Verify 6-digit access code
app.post('/api/client/auth/verify-code', (req, res) => {
  const { email, code } = req.body || {};
  const normalizedEmail = (email || '').toLowerCase().trim();

  const otpData = activeClientOtpCodes.get(normalizedEmail);
  const isValid = Boolean(
    otpData && typeof code === 'string' && safeEqualStrings(otpData.code, code) && Date.now() <= otpData.expiresAt
  );

  if (!isValid) {
    return res.status(401).json({ success: false, error: 'Código de acceso incorrecto o expirado.' });
  }

  activeClientOtpCodes.delete(normalizedEmail);

  const clientToken = issueSignedClientToken(normalizedEmail);
  const matchedContact = cachedCrmContacts.find((c) => c.email.toLowerCase() === normalizedEmail);
  const project = cachedClientProjects.find(
    (p) =>
      (matchedContact?.linkedProjectId && p.id === matchedContact.linkedProjectId) ||
      p.clientEmail.toLowerCase() === normalizedEmail
  );

  const session = {
    id: matchedContact?.id,
    email: normalizedEmail,
    username: matchedContact?.username || normalizedEmail.split('@')[0],
    name: matchedContact?.fullName || project?.clientName || 'Usuario Registrado',
    company:
      matchedContact?.companyName ||
      project?.company ||
      (matchedContact?.contactType === 'individual' ? 'Contacto Individual' : 'Organización'),
    companyId: matchedContact?.companyId,
    role: matchedContact?.roleTitle || 'Usuario Registrado',
    contactType: matchedContact?.contactType || 'individual',
    hasActiveService: matchedContact ? matchedContact.hasActiveService : Boolean(project),
    linkedProjectId: matchedContact?.linkedProjectId || project?.id,
    expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
  };

  activeClientSessions.set(clientToken, session);

  return res.json({
    success: true,
    token: clientToken,
    client: session,
  });
});

// 3. Client Auth: Verify session
app.get('/api/client/auth/verify-session', (req, res) => {
  const client = getClientFromRequest(req);
  if (client) {
    return res.json({ success: true, client });
  }
  return res.status(401).json({ success: false, error: 'Sesión expirada' });
});

// 4. Client Dashboard Overview (Project, Corporate Group, Inquiries, Tickets, Bookings)
app.get('/api/client/dashboard', async (req, res) => {
  await hydratePortalAndStockFromSupabase();
  const client = getClientFromRequest(req);
  if (!client) {
    return res.status(401).json({ error: 'Acceso no autorizado al portal' });
  }

  const matchedContact = cachedCrmContacts.find(
    (c) => c.email.toLowerCase() === client.email.toLowerCase()
  );

  const companyId = client.companyId || matchedContact?.companyId;
  const companyProfile = companyId
    ? cachedCrmCompanies.find((c) => c.id === companyId) || null
    : cachedCrmCompanies.find(
        (c) => c.name.toLowerCase() === (client.company || '').toLowerCase()
      ) || null;

  const corporateColleagues = companyProfile
    ? cachedCrmContacts
        .filter((c) => c.companyId === companyProfile.id)
        .map((c) => ({
          id: c.id,
          fullName: c.fullName,
          email: c.email,
          username: c.username,
          phone: c.phone,
          roleTitle: c.roleTitle,
          portalAccessStatus: c.portalAccessStatus,
          hasActiveService: c.hasActiveService,
        }))
    : [];

  // Resolve project only if linked or matching email/company with active service
  const project =
    cachedClientProjects.find(
      (p) =>
        (client.linkedProjectId && p.id === client.linkedProjectId) ||
        (matchedContact?.linkedProjectId && p.id === matchedContact.linkedProjectId) ||
        p.clientEmail.toLowerCase() === client.email.toLowerCase() ||
        (companyProfile &&
          matchedContact?.hasActiveService &&
          p.company.toLowerCase() === companyProfile.name.toLowerCase())
    ) || null;

  const inquiries = cachedClientInquiries.filter(
    (i) =>
      i.clientEmail.toLowerCase() === client.email.toLowerCase() ||
      (companyProfile && i.company.toLowerCase() === companyProfile.name.toLowerCase())
  );

  const tickets = cachedSupportTickets.filter(
    (t) =>
      t.clientEmail.toLowerCase() === client.email.toLowerCase() ||
      (companyProfile && t.company.toLowerCase() === companyProfile.name.toLowerCase())
  );

  const bookings = cachedClientBookings.filter(
    (b) =>
      b.clientEmail.toLowerCase() === client.email.toLowerCase() ||
      (companyProfile && b.company.toLowerCase() === companyProfile.name.toLowerCase())
  );

  const relatedOpportunities = cachedOpportunities.filter(
    (o) =>
      o.clientEmail.toLowerCase() === client.email.toLowerCase() ||
      (companyProfile && o.companyId === companyProfile.id) ||
      (companyProfile && (o.company || '').toLowerCase() === companyProfile.name.toLowerCase())
  );

  const relatedQuotes = cachedQuotes.filter(
    (q) =>
      q.clientEmail.toLowerCase() === client.email.toLowerCase() ||
      (companyProfile && (q.clientCompany || '').toLowerCase() === companyProfile.name.toLowerCase())
  );

  return res.json({
    success: true,
    client: {
      ...client,
      hasActiveService: Boolean(project) || Boolean(matchedContact?.hasActiveService),
      contactType: matchedContact?.contactType || client.contactType || 'individual',
      companyId: companyProfile?.id || client.companyId,
    },
    project,
    companyProfile,
    corporateColleagues,
    relatedOpportunities,
    relatedQuotes,
    inquiries,
    tickets,
    bookings,
    paymentConfig: cachedPaymentConfig,
  });
});

// 5. Client: Create Advisory Inquiry
app.post('/api/client/inquiries', async (req, res) => {
  const client = getClientFromRequest(req);
  if (!client) {
    return res.status(401).json({ error: 'Iniciá sesión en tu Portal para enviar consultas.' });
  }
  const { topic, category, question } = req.body || {};

  if (!topic || !question) {
    return res.status(400).json({ error: 'Título y consulta son requeridos' });
  }

  const newInquiry = {
    id: `inq-${Date.now()}`,
    clientEmail: client.email,
    clientName: client.name || 'Cliente',
    company: client.company || 'Empresa',
    topic,
    category: category || 'architecture',
    question,
    status: 'pending' as const,
    messages: [
      {
        id: `msg-${Date.now()}`,
        sender: 'client' as const,
        senderName: client.name || 'Cliente',
        text: question,
        createdAt: new Date().toISOString(),
      },
    ],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  // Level-1 Autonomous Portal Support Triage (resolves silently without interrupting Gastón)
  let autopilotReplyText: string | null = null;
  if (cachedAutopilotConfig.channels.portal_support !== 'paused') {
    const decision = await processInboundAutonomousMessage({
      channel: 'portal',
      externalId: client.email,
      senderName: client.name || 'Cliente',
      senderEmail: client.email,
      messageText: `[Consulta Portal: ${topic}] ${question}`,
      config: cachedAutopilotConfig,
      store: {
        opportunities: cachedOpportunities,
        contacts: cachedCrmContacts,
        quotes: cachedQuotes,
        projects: cachedClientProjects,
        bookings: cachedClientBookings,
        tickets: cachedSupportTickets,
        serviceStock: cachedServiceStock,
      },
      aiClient: ai,
      groqApiKey: process.env.GROQ_API_KEY,
    }).catch(() => null);

    if (decision) {
      const nowIso = new Date().toISOString();
      if (decision.shouldDispatchReply && decision.replyText) {
        autopilotReplyText = decision.replyText;
        (newInquiry.messages as any[]).push({
          id: `msg-agent-${Date.now() + 1}`,
          sender: 'gaston',
          senderName: 'Asistente Autónomo ARN',
          text: decision.replyText,
          createdAt: nowIso,
        });
        (newInquiry as any).status = decision.vipEscalation ? 'pending' : 'answered';
      }
      if (decision.vipEscalation) {
        cachedAgentEscalations.unshift({
          ...decision.vipEscalation,
          id: `esc-portal-${Date.now()}`,
          status: 'open',
          createdAt: nowIso,
        });
      }
      cachedAgentActivityLogs.unshift({
        ...decision.activityLog,
        id: `log-portal-${Date.now()}`,
        createdAt: nowIso,
      });
      await persistAutopilotStores();
    }
  }

  cachedClientInquiries.unshift(newInquiry);
  await persistCollectionStore(
    'client_inquiries',
    'store_client_inquiries',
    cachedClientInquiries,
    (inq: any) => ({
      id: inq.id,
      client_email: inq.clientEmail,
      company: inq.company,
      topic: inq.topic,
      status: inq.status,
      inquiry_data: inq,
      created_at: inq.createdAt,
      updated_at: inq.updatedAt,
    })
  );
  return res.json({ success: true, inquiry: newInquiry, autopilotReply: autopilotReplyText });
});

// 6. Client: Add Message to Inquiry Thread
app.post('/api/client/inquiries/:id/messages', async (req, res) => {
  const { id } = req.params;
  const { text } = req.body || {};
  const client = getClientFromRequest(req);
  if (!client) {
    return res.status(401).json({ error: 'Sesión requerida para responder en el hilo.' });
  }

  await hydratePortalAndStockFromSupabase();
  const inquiry = cachedClientInquiries.find((i) => i.id === id);
  if (!inquiry) {
    return res.status(404).json({ error: 'Consulta no encontrada' });
  }

  const newMessage = {
    id: `msg-${Date.now()}`,
    sender: 'client' as const,
    senderName: client.name || 'Cliente',
    text,
    createdAt: new Date().toISOString(),
  };

  inquiry.messages.push(newMessage);
  inquiry.status = 'pending';
  inquiry.updatedAt = new Date().toISOString();

  await persistCollectionStore(
    'client_inquiries',
    'store_client_inquiries',
    cachedClientInquiries,
    (inq: any) => ({
      id: inq.id,
      client_email: inq.clientEmail,
      company: inq.company,
      topic: inq.topic,
      status: inq.status,
      inquiry_data: inq,
      created_at: inq.createdAt,
      updated_at: inq.updatedAt,
    })
  );

  return res.json({ success: true, message: newMessage });
});

// 7. Client: Open Support Ticket
app.post('/api/client/tickets', async (req, res) => {
  const client = getClientFromRequest(req);
  if (!client) {
    return res.status(401).json({ error: 'Iniciá sesión en tu Portal para abrir tickets de soporte.' });
  }
  const { subject, severity, systemArea, description } = req.body || {};

  if (!subject || !description) {
    return res.status(400).json({ error: 'Asunto y detalle del problema son requeridos' });
  }

  const slaMap = {
    critical: 2,
    high: 4,
    medium: 8,
    low: 24,
  };

  const newTicket = {
    id: `tick-${Date.now()}`,
    ticketNumber: `TICK-${Math.floor(1000 + Math.random() * 9000)}`,
    clientEmail: client.email,
    clientName: client.name || 'Cliente',
    company: client.company || 'Empresa',
    subject,
    severity: severity || 'medium',
    systemArea: systemArea || 'servers',
    description,
    status: 'open' as const,
    slaHours: slaMap[severity as keyof typeof slaMap] || 8,
    createdAt: new Date().toISOString(),
  };

  cachedSupportTickets.unshift(newTicket);
  await persistCollectionStore(
    'support_tickets',
    'store_support_tickets',
    cachedSupportTickets,
    (t: any) => ({
      id: t.id,
      ticket_number: t.ticketNumber,
      client_email: t.clientEmail,
      company: t.company,
      severity: t.severity,
      status: t.status,
      ticket_data: t,
      created_at: t.createdAt,
    })
  );

  // Autonomous Ticket Triage: Critical escalates to VIP; non-critical logged silently for triage
  const nowIso = new Date().toISOString();
  if (newTicket.severity === 'critical') {
    cachedAgentEscalations.unshift({
      id: `esc-tick-${Date.now()}`,
      severity: 'critical',
      reason: 'critical_sla_unresolved',
      channel: 'portal_support',
      title: `Ticket Crítico ${newTicket.ticketNumber} · ${newTicket.company}`,
      summary: `${newTicket.subject}: ${String(description).slice(0, 140)}`,
      suggestedAction: 'Revisar incidente SLA crítico (2h) en Portal Clientes.',
      clientName: newTicket.clientName,
      clientEmail: newTicket.clientEmail,
      status: 'open',
      createdAt: nowIso,
    });
    cachedAgentActivityLogs.unshift({
      id: `log-tick-${Date.now()}`,
      channel: 'portal_support',
      actionType: 'critical_ticket_escalated',
      targetLabel: `${newTicket.company} (${newTicket.ticketNumber})`,
      outcome: 'vip_escalated',
      noiseSuppressed: false,
      estimatedMinutesSaved: 5,
      detail: `Ticket crítico escalado inmediatamente a Bandeja VIP.`,
      createdAt: nowIso,
    });
  } else {
    cachedAgentActivityLogs.unshift({
      id: `log-tick-${Date.now()}`,
      channel: 'portal_support',
      actionType: 'ticket_triaged_silently',
      targetLabel: `${newTicket.company} (${newTicket.ticketNumber})`,
      outcome: 'resolved_silently',
      noiseSuppressed: true,
      estimatedMinutesSaved: 10,
      detail: `Ticket ${newTicket.severity} clasificado y encolado sin interrumpir a Gastón.`,
      createdAt: nowIso,
    });
  }
  await persistAutopilotStores();

  return res.json({ success: true, ticket: newTicket });
});

// In-memory / Runtime Booking Availability Config (Configurable from Admin Dashboard)
let cachedBookingAvailability: BookingAvailabilityConfig = {
  ...DEFAULT_BOOKING_AVAILABILITY,
  slots: DEFAULT_BOOKING_AVAILABILITY.slots.map((s) => ({ ...s })),
  enabledWeekdays: [...DEFAULT_BOOKING_AVAILABILITY.enabledWeekdays],
  blockedDates: [...DEFAULT_BOOKING_AVAILABILITY.blockedDates],
};

function computeOccupiedSlotsByDate(): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  for (const b of cachedClientBookings) {
    if (!b.date || !b.timeSlot || (b as any).status === 'cancelled') continue;
    if (!map[b.date]) map[b.date] = [];
    if (!map[b.date].includes(b.timeSlot)) {
      map[b.date].push(b.timeSlot);
    }
  }
  return map;
}

// 8A. Public & Portal: Get Real-Time Booking Availability & Occupied Slots
app.get('/api/bookings/availability', async (_req, res) => {
  await hydratePortalAndStockFromSupabase();
  return res.json({
    success: true,
    config: cachedBookingAvailability,
    occupiedSlotsByDate: computeOccupiedSlotsByDate(),
  });
});

// 8B. Admin Side: Update Booking Availability Rules, Slots, Blocked Dates & Meet Link
app.put('/api/admin/bookings/availability', requireAdminAuth, async (req, res) => {
  const { notificationEmail, googleMeetUrl, enabledWeekdays, slots, blockedDates } =
    req.body || {};

  if (typeof notificationEmail === 'string' && notificationEmail.trim()) {
    cachedBookingAvailability.notificationEmail = notificationEmail.trim();
  }
  if (typeof googleMeetUrl === 'string' && googleMeetUrl.trim()) {
    cachedBookingAvailability.googleMeetUrl = googleMeetUrl.trim();
    if (cachedSiteConfig?.booking) {
      cachedSiteConfig.booking.googleMeetUrl = googleMeetUrl.trim();
    }
  }
  if (Array.isArray(enabledWeekdays) && enabledWeekdays.length > 0) {
    cachedBookingAvailability.enabledWeekdays = enabledWeekdays
      .map(Number)
      .filter((d) => d >= 0 && d <= 6);
  }
  if (Array.isArray(slots) && slots.length > 0) {
    cachedBookingAvailability.slots = slots.map((s: any) => ({
      id: String(s.id || `slot-${Date.now()}`),
      label: String(s.label || s.value || '15:00 hs'),
      value: String(s.value || '15:00 - 15:45 (GMT-3)'),
      tag: String(s.tag || 'Turno'),
      enabled: Boolean(s.enabled),
    }));
  }
  if (Array.isArray(blockedDates)) {
    cachedBookingAvailability.blockedDates = blockedDates
      .map((d: any) => String(d).trim())
      .filter(Boolean);
  }

  if (supabase) {
    try {
      await supabase.from('crm_settings').upsert({
        id: 'booking_availability',
        config: cachedBookingAvailability,
        updated_at: new Date().toISOString(),
      });
    } catch (err) {
      console.warn('[Booking Availability Persist] warning:', err);
    }
  }

  return res.json({
    success: true,
    config: cachedBookingAvailability,
    occupiedSlotsByDate: computeOccupiedSlotsByDate(),
  });
});

// 8C. Client & Public: Book Consulting Advisory Call (Automated Meet Link + Google Calendar + .ICS Resend Email + Slot Lock)
app.post('/api/client/bookings', async (req, res) => {
  const client = getClientFromRequest(req);
  const { type, date, timeSlot, agendaTopic, clientEmail, clientName, company, phone } =
    req.body || {};

  const resolvedEmail = (
    client?.email ||
    clientEmail ||
    'cliente@empresa.com'
  )
    .trim()
    .toLowerCase();
  const resolvedName = (
    client?.name ||
    clientName ||
    resolvedEmail.split('@')[0] ||
    'Cliente'
  ).trim();
  const resolvedCompany = (
    client?.company ||
    company ||
    'Contacto Individual'
  ).trim();
  const resolvedPhone = (phone || '').trim();
  const resolvedType = type || 'discovery_ia';
  const resolvedDate = date || new Date().toISOString().split('T')[0];
  const resolvedSlot = timeSlot || '15:00 - 15:45 (GMT-3)';
  const resolvedTopic = (
    agendaTopic || 'Reunión de diagnóstico técnico y seguimiento de arquitectura'
  ).trim();

  // Check if date is blocked or slot is already occupied
  if (cachedBookingAvailability.blockedDates.includes(resolvedDate)) {
    return res.status(409).json({
      success: false,
      error: `La fecha ${resolvedDate} no tiene disponibilidad habilitada. Por favor elegí otro día hábil.`,
      occupiedSlotsByDate: computeOccupiedSlotsByDate(),
    });
  }

  const alreadyOccupied = cachedClientBookings.some(
    (b) => b.date === resolvedDate && b.timeSlot === resolvedSlot
  );
  if (alreadyOccupied) {
    return res.status(409).json({
      success: false,
      error: `El horario ${resolvedSlot} del día ${resolvedDate} ya fue reservado. Por favor seleccioná otro horario disponible.`,
      occupiedSlotsByDate: computeOccupiedSlotsByDate(),
    });
  }

  const baseMeetUrl =
    cachedBookingAvailability.googleMeetUrl ||
    cachedSiteConfig?.booking?.googleMeetUrl ||
    SITE_CONFIG.booking.googleMeetUrl ||
    'https://meet.google.com/gastonbarea-consultoria';

  const googleCalendarUrl = buildGoogleCalendarInviteUrl({
    clientName: resolvedName,
    company: resolvedCompany,
    type: resolvedType,
    date: resolvedDate,
    timeSlot: resolvedSlot,
    meetingUrl: baseMeetUrl,
    agendaTopic: resolvedTopic,
  });

  const bookingId = `book-${Date.now()}`;

  // Ensure contact exists in CRM directory & update nextAction on any related Opportunity
  if (resolvedEmail && resolvedEmail !== 'cliente@empresa.com') {
    const existingContact = cachedCrmContacts.find(
      (c) => c.email.toLowerCase() === resolvedEmail
    );
    if (!existingContact) {
      cachedCrmContacts.unshift({
        id: `cnt-book-${Date.now()}`,
        fullName: resolvedName,
        email: resolvedEmail,
        username: resolvedEmail.split('@')[0],
        password: 'cliente2026',
        phone: resolvedPhone || undefined,
        roleTitle: 'Ejecutivo / Solicitante Meet',
        contactType:
          resolvedCompany && resolvedCompany !== 'Contacto Individual'
            ? 'corporate_member'
            : 'individual',
        companyName: resolvedCompany,
        portalAccessStatus: 'active',
        hasActiveService: false,
        notes: `Agendó sesión ${getBookingTypeLabel(resolvedType)} para el ${resolvedDate} (${resolvedSlot}).`,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    }

    cachedOpportunities.forEach((opp) => {
      if (opp.clientEmail.toLowerCase() === resolvedEmail) {
        opp.notes = `${opp.notes ? opp.notes + '\n' : ''}[Meet Agendado ${resolvedDate} · ${resolvedSlot}]: ${resolvedTopic}`;
        opp.updatedAt = new Date().toISOString();
      }
    });
  }

  let emailSent = false;
  if (resolvedEmail && resolvedEmail.includes('@') && resolvedEmail !== 'cliente@empresa.com') {
    try {
      const emailResult = await sendBookingConfirmationEmail({
        bookingId,
        clientName: resolvedName,
        clientEmail: resolvedEmail,
        company: resolvedCompany,
        phone: resolvedPhone,
        type: resolvedType,
        date: resolvedDate,
        timeSlot: resolvedSlot,
        meetingUrl: baseMeetUrl,
        googleCalendarUrl,
        agendaTopic: resolvedTopic,
      });
      emailSent = Boolean(emailResult?.success);
    } catch (err) {
      console.warn('[Booking Email Dispatch Warning]:', err);
    }
  }

  if (resolvedPhone) {
    dispatchWhatsAppMessage({
      toPhone: resolvedPhone,
      contextType: 'lead_alert',
      message: `Hola ${resolvedName}, confirmamos tu videollamada Google Meet con Gastón Barea (${getBookingTypeLabel(
        resolvedType
      )}) para el día ${resolvedDate} a las ${resolvedSlot}.\n\n🎥 Sala Google Meet: ${baseMeetUrl}\n📅 Agregar a Google Calendar: ${googleCalendarUrl}`,
    }).catch(() => {});
  }

  const newBooking = {
    id: bookingId,
    clientEmail: resolvedEmail,
    clientName: resolvedName,
    company: resolvedCompany,
    phone: resolvedPhone || undefined,
    type: resolvedType,
    date: resolvedDate,
    timeSlot: resolvedSlot,
    meetingUrl: baseMeetUrl,
    googleCalendarUrl,
    emailSent,
    agendaTopic: resolvedTopic,
    status: 'confirmed' as const,
    createdAt: new Date().toISOString(),
  };

  cachedClientBookings.unshift(newBooking);
  await persistCollectionStore(
    'client_bookings',
    'store_client_bookings',
    cachedClientBookings,
    (b: any) => ({
      id: b.id,
      client_email: b.clientEmail,
      client_name: b.clientName,
      company: b.company,
      date: b.date,
      time_slot: b.timeSlot,
      status: b.status || 'confirmed',
      booking_data: b,
      created_at: b.createdAt,
    })
  );

  const whatsappText = `Hola Gastón, acabo de agendar nuestra videollamada "${getBookingTypeLabel(
    resolvedType
  )}" para el día ${resolvedDate} en el horario ${resolvedSlot}. Tema: ${resolvedTopic}`;
  const whatsappConfirmUrl = `https://wa.me/${
    SITE_CONFIG.whatsapp.phoneNumber || '5492804697193'
  }?text=${encodeURIComponent(whatsappText)}`;

  return res.json({
    success: true,
    booking: newBooking,
    emailSent,
    googleCalendarUrl,
    whatsappConfirmUrl,
    occupiedSlotsByDate: computeOccupiedSlotsByDate(),
  });
});

// 9. Admin Side: View all client inquiries & tickets
app.get('/api/admin/client-portal/overview', requireAdminAuth, async (_req, res) => {
  await hydratePortalAndStockFromSupabase();
  return res.json({
    success: true,
    projects: cachedClientProjects,
    inquiries: cachedClientInquiries,
    tickets: cachedSupportTickets,
    bookings: cachedClientBookings,
  });
});

// 10. Admin Side: Reply to Client Inquiry
app.post('/api/admin/client-portal/inquiries/:id/reply', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  const { replyText } = req.body || {};

  await hydratePortalAndStockFromSupabase();
  const inquiry = cachedClientInquiries.find((i) => i.id === id);
  if (!inquiry) {
    return res.status(404).json({ error: 'Consulta no encontrada' });
  }

  const replyMessage = {
    id: `msg-${Date.now()}`,
    sender: 'gaston' as const,
    senderName: 'Gastón Barea (Arquitecto de Software)',
    text: replyText,
    createdAt: new Date().toISOString(),
  };

  inquiry.messages.push(replyMessage);
  inquiry.status = 'answered';
  inquiry.updatedAt = new Date().toISOString();

  await persistCollectionStore(
    'client_inquiries',
    'store_client_inquiries',
    cachedClientInquiries,
    (inq: any) => ({
      id: inq.id,
      client_email: inq.clientEmail,
      company: inq.company,
      topic: inq.topic,
      status: inq.status,
      inquiry_data: inq,
      created_at: inq.createdAt,
      updated_at: inq.updatedAt,
    })
  );

  return res.json({ success: true, inquiry, message: replyMessage });
});

// 11. Admin Side: Update Ticket Status
app.patch('/api/admin/client-portal/tickets/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  const { status, resolutionNotes } = req.body || {};

  await hydratePortalAndStockFromSupabase();
  const ticket = cachedSupportTickets.find((t) => t.id === id);
  if (!ticket) {
    return res.status(404).json({ error: 'Ticket no encontrado' });
  }

  ticket.status = status || ticket.status;
  if (resolutionNotes) ticket.resolutionNotes = resolutionNotes;
  if (status === 'closed' || status === 'fix_deployed') {
    ticket.resolvedAt = new Date().toISOString();
  }

  await persistCollectionStore(
    'support_tickets',
    'store_support_tickets',
    cachedSupportTickets,
    (t: any) => ({
      id: t.id,
      ticket_number: t.ticketNumber,
      client_email: t.clientEmail,
      company: t.company,
      severity: t.severity,
      status: t.status,
      ticket_data: t,
      created_at: t.createdAt,
    })
  );

  return res.json({ success: true, ticket });
});

// 11B. Admin Side: Live Update Client Project (Progress %, Active Sprint, Staging URL, Milestones 40/40/20 & Sprint Log)
app.patch('/api/admin/client-portal/projects/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  const {
    progressPercent,
    status,
    activeSprint,
    stagingUrl,
    repositoryUrl,
    estimatedDelivery,
    milestoneId,
    milestoneStatus,
    milestonePaymentStatus,
    newUpdateTitle,
    newUpdateSummary,
  } = req.body || {};

  const projIdx = cachedClientProjects.findIndex((p) => p.id === id);
  if (projIdx === -1) {
    return res.status(404).json({ error: 'Proyecto no encontrado' });
  }

  const project = { ...cachedClientProjects[projIdx] };

  if (typeof progressPercent === 'number') {
    project.progressPercent = Math.max(0, Math.min(100, progressPercent));
  }
  if (status) project.status = status;
  if (typeof activeSprint === 'string') project.activeSprint = activeSprint.trim();
  if (typeof stagingUrl === 'string') project.stagingUrl = stagingUrl.trim();
  if (typeof repositoryUrl === 'string') project.repositoryUrl = repositoryUrl.trim();
  if (typeof estimatedDelivery === 'string') project.estimatedDelivery = estimatedDelivery.trim();

  if (milestoneId && Array.isArray(project.milestones)) {
    project.milestones = project.milestones.map((m: any) => {
      if (m.id !== milestoneId) return m;
      const updatedMilestone = { ...m };
      if (milestoneStatus) {
        updatedMilestone.status = milestoneStatus;
        if (milestoneStatus === 'completed' && !updatedMilestone.completedAt) {
          updatedMilestone.completedAt = new Date().toISOString().split('T')[0];
        }
      }
      if (milestonePaymentStatus) {
        updatedMilestone.paymentStatus = milestonePaymentStatus;
      }
      return updatedMilestone;
    });
  }

  if (newUpdateTitle && String(newUpdateTitle).trim()) {
    const today = new Date().toISOString().split('T')[0];
    const updateEntry = {
      id: `upd-${Date.now()}`,
      date: today,
      title: String(newUpdateTitle).trim(),
      summary: String(newUpdateSummary || newUpdateTitle).trim(),
      author: 'Gastón Barea (PMO)',
    };
    project.recentUpdates = [updateEntry, ...(project.recentUpdates || [])];
  }

  cachedClientProjects[projIdx] = project;

  if (supabase) {
    try {
      await persistCollectionStore(
        'client_projects',
        'store_client_projects',
        cachedClientProjects,
        (p: any) => ({
          id: p.id,
          client_email: p.clientEmail,
          client_name: p.clientName,
          company: p.company,
          project_data: p,
          updated_at: new Date().toISOString(),
        })
      );
    } catch (err) {
      console.warn('[Admin Project Patch] Supabase sync warning:', err);
    }
  }

  return res.json({ success: true, project });
});

// 11C. Admin Side: Manage or Release Consulting Bookings (Complete, Reschedule, or Free Slot)
app.patch('/api/admin/client-portal/bookings/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  const { status, date, timeSlot, releaseSlot } = req.body || {};

  await hydratePortalAndStockFromSupabase();

  if (releaseSlot) {
    cachedClientBookings = cachedClientBookings.filter((b) => b.id !== id);
    await deleteFromCollectionStore(
      'client_bookings',
      'store_client_bookings',
      id,
      cachedClientBookings
    );
    return res.json({
      success: true,
      bookings: cachedClientBookings,
      occupiedSlotsByDate: computeOccupiedSlotsByDate(),
    });
  }

  const bIdx = cachedClientBookings.findIndex((b) => b.id === id);
  if (bIdx === -1) {
    return res.status(404).json({ error: 'Reserva no encontrada' });
  }

  const updated = {
    ...cachedClientBookings[bIdx],
    ...(status ? { status } : {}),
    ...(date ? { date } : {}),
    ...(timeSlot ? { timeSlot } : {}),
  };
  cachedClientBookings[bIdx] = updated;

  await persistCollectionStore(
    'client_bookings',
    'store_client_bookings',
    cachedClientBookings,
    (b: any) => ({
      id: b.id,
      client_email: b.clientEmail,
      client_name: b.clientName,
      company: b.company,
      date: b.date,
      time_slot: b.timeSlot,
      status: b.status || 'confirmed',
      booking_data: b,
      created_at: b.createdAt,
    })
  );

  return res.json({
    success: true,
    booking: updated,
    bookings: cachedClientBookings,
    occupiedSlotsByDate: computeOccupiedSlotsByDate(),
  });
});

// 12. Admin Side: Live Test Transactional Email (Resend.com + CyberPanel notificaciones@gastonbarea.com)
app.post('/api/admin/test-email', requireAdminAuth, async (req, res) => {
  try {
    const recipient = (req.body?.to || '').trim() || undefined;
    const testResult = await sendTestTransactionalEmail(recipient);
    if (!testResult.success) {
      return res.status(400).json(testResult);
    }
    return res.json(testResult);
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: err?.message || 'Error inesperado al probar envío de correo.',
    });
  }
});

// ============================================================================
// 13. ARN ENGINE (AUTOMATED RELATIONSHIP NETWORK — ZERO-FORM & AUTOPILOT)
// ============================================================================

async function resolveArnCommandWithAi(
  rawInput: string,
  contactChannel?: string,
  overrideEmployeeCount?: number,
  preferredStockId?: string,
  preferredEngine: PreferredAiEngine = 'auto'
): Promise<ParsedArnCommand> {
  const deterministic = parseNaturalArnCommand(
    rawInput,
    contactChannel,
    overrideEmployeeCount,
    cachedServiceStock,
    preferredStockId
  );
  if ((!ai && !process.env.GROQ_API_KEY) || !rawInput || rawInput.trim().length < 8) {
    return deterministic;
  }

  try {
    let parsedJson: Record<string, any> = {};

    const tryGroqParser = async () => {
      if (!process.env.GROQ_API_KEY) return;
      const groqJson = await callGroqCloudLpu({
        systemPrompt:
          'Extraé las entidades comerciales del mensaje para el motor ARN. Devolvé un objeto JSON con: clientName, clientEmail, companyName, phone, employeeCount (number), serviceCategory (software_architecture | odoo_erp | ecommerce_b2b2c | fractional_cto | linux_docker | bi_analytics), estimatedValue (number), currency (USD | ARS), shouldGenerateQuote (boolean), shouldActivateKickoff (boolean), summaryTitle.',
        userPrompt: `Texto: "${rawInput}"\nCanal: "${contactChannel || ''}"\nDotación: "${overrideEmployeeCount || ''}"`,
        jsonMode: true,
        maxTokens: 350,
        timeoutMs: 2500,
      });
      if (groqJson) {
        parsedJson = JSON.parse(groqJson);
      }
    };

    const tryGeminiParser = async () => {
      if (!ai) return;
      const aiCall = ai.models.generateContent({
        model: 'gemini-3-flash-preview',
        contents: `Extraé las entidades comerciales, dotación de empleados y técnicas de la siguiente nota o mensaje natural para el motor ARN de Gastón Barea.\nTexto: "${rawInput}"\nCanal adicional: "${contactChannel || ''}"\nCantidad de empleados indicada: "${overrideEmployeeCount || ''}"`,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              clientName: { type: Type.STRING },
              clientEmail: { type: Type.STRING },
              companyName: { type: Type.STRING },
              phone: { type: Type.STRING },
              employeeCount: {
                type: Type.NUMBER,
                description: 'Cantidad de empleados de la empresa (ej. 5, 10, 15, 25, 50)',
              },
              serviceCategory: {
                type: Type.STRING,
                description:
                  'Uno de: software_architecture, odoo_erp, ecommerce_b2b2c, fractional_cto, linux_docker, bi_analytics',
              },
              estimatedValue: { type: Type.NUMBER },
              currency: { type: Type.STRING, description: 'USD o ARS' },
              shouldGenerateQuote: { type: Type.BOOLEAN },
              shouldActivateKickoff: { type: Type.BOOLEAN },
              summaryTitle: { type: Type.STRING },
            },
          },
        },
      });

      const timeoutGuard = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('ARN AI parser timeout (2.5s)')), 2500)
      );

      const response = await Promise.race([aiCall, timeoutGuard]);
      parsedJson = JSON.parse((response.text ?? '{}').trim());
    };

    if (preferredEngine === 'groq') {
      try {
        await tryGroqParser();
      } catch {
        // Fallback to Gemini below
      }
      if (Object.keys(parsedJson).length === 0) {
        try {
          await tryGeminiParser();
        } catch {
          // Deterministic fallback
        }
      }
    } else {
      try {
        await tryGeminiParser();
      } catch {
        // Fallback to Groq LPU below
      }
      if (Object.keys(parsedJson).length === 0) {
        try {
          await tryGroqParser();
        } catch {
          // Deterministic fallback
        }
      }
    }
    const validCategories = [
      'software_architecture',
      'odoo_erp',
      'ecommerce_b2b2c',
      'fractional_cto',
      'linux_docker',
      'bi_analytics',
    ];
    const resolvedCategory = validCategories.includes(parsedJson.serviceCategory)
      ? parsedJson.serviceCategory
      : deterministic.serviceCategory;
    const resolvedCompany =
      parsedJson.companyName && parsedJson.companyName.trim().length >= 2
        ? parsedJson.companyName.trim()
        : deterministic.companyName;
    const resolvedCurrency = parsedJson.currency === 'ARS' ? 'ARS' : deterministic.currency;
    const resolvedEmployeeCount =
      overrideEmployeeCount && overrideEmployeeCount >= 1
        ? overrideEmployeeCount
        : typeof parsedJson.employeeCount === 'number' && parsedJson.employeeCount >= 1
        ? parsedJson.employeeCount
        : deterministic.employeeCount;

    const matchedStock = matchServiceFromStock({
      query: rawInput,
      serviceCategory: resolvedCategory,
      preferredStockId,
      serviceStock: cachedServiceStock,
    });

    const tierPricing = calculateEmployeeTierPricing({
      employeeCount: resolvedEmployeeCount,
      serviceCategory: matchedStock.serviceCategory,
      currency: resolvedCurrency,
      preferredStockId: matchedStock.id,
      serviceStock: cachedServiceStock,
    });

    return {
      ...deterministic,
      clientName:
        parsedJson.clientName && parsedJson.clientName.trim().length >= 2
          ? parsedJson.clientName.trim()
          : deterministic.clientName,
      clientEmail:
        parsedJson.clientEmail && parsedJson.clientEmail.includes('@')
          ? parsedJson.clientEmail.trim().toLowerCase()
          : deterministic.clientEmail,
      companyName: resolvedCompany,
      phone: parsedJson.phone || deterministic.phone,
      serviceCategory: matchedStock.serviceCategory,
      employeeCount: tierPricing.employeeCount,
      companyScale: tierPricing.companyScale,
      employeeRangeLabel: tierPricing.employeeRangeLabel,
      stockServiceId: matchedStock.id,
      stockServiceCode: matchedStock.code,
      valueProposition: matchedStock.valueProposition,
      baseImplementationCost: tierPricing.baseImplementationCost,
      scaleIncrementCost: tierPricing.scaleIncrementCost,
      monthlySupportFee: tierPricing.monthlySupportFee,
      monthlySupportDetails: tierPricing.monthlySupportDetails,
      estimatedValue: tierPricing.totalImplementationCost,
      currency: resolvedCurrency,
      shouldGenerateQuote:
        typeof parsedJson.shouldGenerateQuote === 'boolean'
          ? parsedJson.shouldGenerateQuote
          : deterministic.shouldGenerateQuote,
      shouldActivateKickoff:
        typeof parsedJson.shouldActivateKickoff === 'boolean'
          ? parsedJson.shouldActivateKickoff
          : deterministic.shouldActivateKickoff,
      summaryTitle:
        resolvedCompany && resolvedCompany !== 'Contacto Individual'
          ? `${matchedStock.name} · ${resolvedCompany}`
          : matchedStock.name,
    };
  } catch (err) {
    console.warn('[ARN AI Parser Fallback]:', err);
    return deterministic;
  }
}

// 13.0 ARN Service Stock Catalog Endpoints (Micro / PyME / Grande controllable pricing)
app.get('/api/arn/service-stock', async (_req, res) => {
  await hydratePortalAndStockFromSupabase();
  return res.json({
    success: true,
    serviceStock: cachedServiceStock,
  });
});

app.post('/api/arn/service-stock', requireAdminAuth, async (req, res) => {
  const payload = req.body || {};
  if (!payload.name || !payload.scales) {
    return res
      .status(400)
      .json({ error: 'Completá el nombre del servicio y sus 3 escalas (Micro, PyME, Grande).' });
  }

  await hydratePortalAndStockFromSupabase();

  const newStockItem = {
    ...payload,
    id: payload.id || `stk-custom-${Date.now()}`,
    code: payload.code || `ARN-STK-0${cachedServiceStock.length + 1}`,
    active: payload.active !== false,
    updatedAt: new Date().toISOString(),
  };

  cachedServiceStock.unshift(newStockItem);
  await persistCollectionStore(
    'arn_service_stock',
    'store_arn_service_stock',
    cachedServiceStock,
    (s: any) => ({
      id: s.id,
      code: s.code,
      name: s.name,
      service_category: s.serviceCategory,
      active: s.active !== false,
      stock_data: s,
      updated_at: s.updatedAt || new Date().toISOString(),
    })
  );
  return res.json({
    success: true,
    item: newStockItem,
    serviceStock: cachedServiceStock,
  });
});

app.put('/api/arn/service-stock/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  await hydratePortalAndStockFromSupabase();
  const idx = cachedServiceStock.findIndex((s) => s.id === id);
  if (idx === -1) {
    return res.status(404).json({ error: 'Servicio no encontrado en el Stock ARN.' });
  }

  const updated = {
    ...cachedServiceStock[idx],
    ...req.body,
    id,
    scales: {
      micro: {
        ...cachedServiceStock[idx].scales.micro,
        ...(req.body?.scales?.micro || {}),
      },
      pyme: {
        ...cachedServiceStock[idx].scales.pyme,
        ...(req.body?.scales?.pyme || {}),
      },
      grande: {
        ...cachedServiceStock[idx].scales.grande,
        ...(req.body?.scales?.grande || {}),
      },
    },
    updatedAt: new Date().toISOString(),
  };

  cachedServiceStock[idx] = updated;
  await persistCollectionStore(
    'arn_service_stock',
    'store_arn_service_stock',
    cachedServiceStock,
    (s: any) => ({
      id: s.id,
      code: s.code,
      name: s.name,
      service_category: s.serviceCategory,
      active: s.active !== false,
      stock_data: s,
      updated_at: s.updatedAt || new Date().toISOString(),
    })
  );
  return res.json({
    success: true,
    item: updated,
    serviceStock: cachedServiceStock,
  });
});

app.delete('/api/arn/service-stock/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  await hydratePortalAndStockFromSupabase();
  cachedServiceStock = cachedServiceStock.filter((s) => s.id !== id);
  await deleteFromCollectionStore(
    'arn_service_stock',
    'store_arn_service_stock',
    id,
    cachedServiceStock
  );
  return res.json({
    success: true,
    serviceStock: cachedServiceStock,
  });
});

// 13A. Admin Omnibar: Natural Language / Voice / WhatsApp Command Execution
app.post('/api/arn/command', requireAdminAuth, async (req, res) => {
  const { commandText, employeeCount, stockServiceId, preferredEngine } = req.body || {};
  if (!commandText || !String(commandText).trim()) {
    return res.status(400).json({ error: 'Ingresá o dictá una instrucción en lenguaje natural.' });
  }

  const validEngine: PreferredAiEngine =
    preferredEngine === 'groq' || preferredEngine === 'gemini' ? preferredEngine : 'auto';

  const isPortalUserOnlyCommand =
    /(registrar usuario|crear usuario|alta de usuario|habilitar acceso|bloquear acceso|revocar acceso|suspender usuario|activar usuario|reactivar usuario|auditar usuarios|listar usuarios|resetear clave|cambiar clave)/i.test(
      String(commandText)
    ) && !/(cotiz|presupuest|propuesta|40\/40\/20|kickoff|oportunidad)/i.test(String(commandText));

  if (isPortalUserOnlyCommand) {
    const agentRun = await runArnAutonomousAgent({
      prompt: String(commandText),
      callerRole: 'admin_arn',
      preferredEngine: validEngine,
      aiClient: ai,
      store: buildAdminArnStoreAdapter(),
    });
    const arnNodes = computeArnRelationshipNodes({
      opportunities: cachedOpportunities,
      companies: cachedCrmCompanies,
      contacts: cachedCrmContacts,
      quotes: cachedQuotes,
      projects: cachedClientProjects,
      bookings: cachedClientBookings,
    });
    return res.json({
      success: true,
      actionsExecuted: agentRun.actionsExecuted,
      finalResponse: agentRun.finalResponse,
      agentTrace: agentRun.agentTrace,
      managedUser: agentRun.artifacts.managedUser || null,
      arnNodes,
      data: {
        opportunities: cachedOpportunities,
        companies: cachedCrmCompanies,
        contacts: cachedCrmContacts,
        quotes: cachedQuotes,
        payments: cachedPayments,
        serviceStock: cachedServiceStock,
      },
    });
  }

  const parsed = await resolveArnCommandWithAi(
    String(commandText),
    undefined,
    employeeCount ? Number(employeeCount) : undefined,
    stockServiceId ? String(stockServiceId) : undefined,
    validEngine
  );
  const actionsExecuted: string[] = [];

  // 1. Upsert Company & Contact in ARN Directory
  const { companyId, contactId } = syncContactAndCompanyFromOpportunity({
    clientName: parsed.clientName,
    clientEmail: parsed.clientEmail,
    clientPhone: parsed.phone,
    company: parsed.companyName,
    stage: parsed.shouldActivateKickoff ? 'won' : 'contacted',
    employeeCount: parsed.employeeCount,
    employeeRangeLabel: parsed.employeeRangeLabel,
  });
  actionsExecuted.push(
    `Nodo ARN sincronizado: ${parsed.clientName} (${parsed.companyName} · ${parsed.employeeRangeLabel}) · Servicio Stock [${parsed.stockServiceCode}]`
  );

  // 2. Create or update Opportunity
  let existingOpp = cachedOpportunities.find(
    (o) =>
      o.clientEmail.toLowerCase() === parsed.clientEmail.toLowerCase() &&
      o.stage !== 'won' &&
      o.stage !== 'lost'
  );

  const oppId = existingOpp?.id || `opp-arn-${Date.now()}`;
  const targetStage = parsed.shouldActivateKickoff
    ? 'won'
    : parsed.shouldGenerateQuote
    ? 'proposal_sent'
    : 'contacted';

  const oppPayload = {
    id: oppId,
    title: parsed.summaryTitle,
    clientName: parsed.clientName,
    clientEmail: parsed.clientEmail,
    clientPhone: parsed.phone || existingOpp?.clientPhone,
    company: parsed.companyName,
    companyId,
    contactId,
    serviceCategory: parsed.serviceCategory,
    stage: targetStage as any,
    value: parsed.estimatedValue,
    currency: parsed.currency,
    employeeCount: parsed.employeeCount,
    companyScale: parsed.companyScale,
    employeeRangeLabel: parsed.employeeRangeLabel,
    stockServiceId: parsed.stockServiceId,
    stockServiceCode: parsed.stockServiceCode,
    valueProposition: parsed.valueProposition,
    baseImplementationCost: parsed.baseImplementationCost,
    scaleIncrementCost: parsed.scaleIncrementCost,
    monthlySupportFee: parsed.monthlySupportFee,
    probability: targetStage === 'won' ? 100 : targetStage === 'proposal_sent' ? 75 : 55,
    notes: `[Comando ARN · ${parsed.stockServiceCode} · ${parsed.employeeRangeLabel}]: ${parsed.extractedNotes}`,
    source: 'manual' as const,
    createdAt: existingOpp?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  if (existingOpp) {
    cachedOpportunities = cachedOpportunities.map((o) => (o.id === oppId ? { ...o, ...oppPayload } : o));
  } else {
    cachedOpportunities.unshift(oppPayload);
  }
  actionsExecuted.push(
    `Oportunidad ARN "${oppPayload.title}" (${oppPayload.currency} $${oppPayload.value.toLocaleString()} + Abono Mensual $${parsed.monthlySupportFee.toLocaleString()}/mes) en etapa ${oppPayload.stage.toUpperCase()}`
  );

  // 3. Auto-generate 40/40/20 Quote from ARN Service Stock if requested
  let createdQuote: any = null;
  let emailResult: any = null;
  if (parsed.shouldGenerateQuote || parsed.shouldActivateKickoff) {
    createdQuote = buildAutonomous404020Quote({
      opportunityId: oppId,
      clientName: parsed.clientName,
      clientEmail: parsed.clientEmail,
      companyName: parsed.companyName,
      serviceCategory: parsed.serviceCategory,
      title: parsed.summaryTitle,
      totalAmount: parsed.estimatedValue,
      currency: parsed.currency,
      employeeCount: parsed.employeeCount,
      preferredStockId: parsed.stockServiceId,
      serviceStock: cachedServiceStock,
      notes: parsed.extractedNotes,
    });
    if (parsed.shouldActivateKickoff) {
      createdQuote.status = 'accepted';
    }
    cachedQuotes.unshift(createdQuote);
    cachedOpportunities = cachedOpportunities.map((o) =>
      o.id === oppId ? { ...o, linkedQuoteId: createdQuote.quoteNumber } : o
    );
    actionsExecuted.push(
      `Cotización 40/40/20 ${createdQuote.quoteNumber} emitida desde Stock [${parsed.stockServiceCode}] (${createdQuote.currency} $${createdQuote.total.toLocaleString()} + Soporte Mensual $${(createdQuote.monthlySupportFee || 250).toLocaleString()}/mes)`
    );

    emailResult = await sendOfficialQuoteEmail({
      quote: createdQuote,
      paymentConfig: cachedPaymentConfig,
    }).catch((err) => ({ success: false, error: err?.message }));
  }

  // 4. Auto-provision 40/40/20 Kickoff Project if requested
  let kickoffProject: any = null;
  if (parsed.shouldActivateKickoff && createdQuote) {
    kickoffProject = await autoProvisionKickoffProject({
      clientName: createdQuote.clientName,
      clientEmail: createdQuote.clientEmail,
      clientPhone: parsed.phone,
      companyName: createdQuote.clientCompany,
      projectTitle: createdQuote.title,
      serviceCategory: createdQuote.serviceCategory,
      totalAmount: createdQuote.total,
      currency: createdQuote.currency,
      quoteNumber: createdQuote.quoteNumber,
    });
    actionsExecuted.push(
      `Proyecto 40/40/20 "${kickoffProject.projectName}" aprovisionado en Portal Clientes (#portal)`
    );
  }

  if (supabase) {
    try {
      await supabase.from('crm_opportunities').upsert({
        id: oppPayload.id,
        title: oppPayload.title,
        client_name: oppPayload.clientName,
        client_email: oppPayload.clientEmail,
        company: oppPayload.company,
        service_category: oppPayload.serviceCategory,
        stage: oppPayload.stage,
        value: oppPayload.value,
        currency: oppPayload.currency,
        probability: oppPayload.probability,
        notes: oppPayload.notes,
        updated_at: new Date().toISOString(),
      });
    } catch {
      // non-blocking
    }
  }

  const arnNodes = computeArnRelationshipNodes({
    opportunities: cachedOpportunities,
    companies: cachedCrmCompanies,
    contacts: cachedCrmContacts,
    quotes: cachedQuotes,
    projects: cachedClientProjects,
    bookings: cachedClientBookings,
  });

  // Generate 4-Stage Agentic Trace for full observability in Admin Omnibar
  let agentTrace: ArnAgentTrace | null = null;
  let finalResponse = '';
  try {
    const adminAdapter = buildAdminArnStoreAdapter();
    const traceRun = await runArnAutonomousAgent({
      prompt: String(commandText),
      callerRole: 'admin_arn',
      overrideEmployeeCount: parsed.employeeCount,
      preferredStockId: parsed.stockServiceId,
      preferredEngine: validEngine,
      aiClient: validEngine === 'groq' ? ai : null,
      store: {
        opportunities: cachedOpportunities,
        companies: cachedCrmCompanies,
        contacts: cachedCrmContacts,
        quotes: cachedQuotes,
        projects: cachedClientProjects,
        inquiries: cachedClientInquiries,
        tickets: cachedSupportTickets,
        bookings: cachedClientBookings,
        serviceStock: cachedServiceStock,
        onPersistQuoteAndOpportunity: () => {},
        onManagePortalUser: adminAdapter.onManagePortalUser,
      },
    });
    agentTrace = traceRun.agentTrace;
    finalResponse = traceRun.finalResponse;
  } catch (traceErr) {
    console.warn('[ARN Agent Trace Non-blocking]:', traceErr);
  }

  return res.json({
    success: true,
    parsed,
    actionsExecuted,
    finalResponse,
    agentTrace,
    opportunity: oppPayload,
    quote: createdQuote,
    project: kickoffProject,
    emailResult,
    arnNodes,
    data: {
      opportunities: cachedOpportunities,
      companies: cachedCrmCompanies,
      contacts: cachedCrmContacts,
      quotes: cachedQuotes,
      payments: cachedPayments,
      serviceStock: cachedServiceStock,
    },
  });
});

function buildAdminArnStoreAdapter() {
  return {
    opportunities: cachedOpportunities,
    companies: cachedCrmCompanies,
    contacts: cachedCrmContacts,
    quotes: cachedQuotes,
    projects: cachedClientProjects,
    inquiries: cachedClientInquiries,
    tickets: cachedSupportTickets,
    bookings: cachedClientBookings,
    serviceStock: cachedServiceStock,
    onUpsertCompanyAndContact: (p: any) =>
      syncContactAndCompanyFromOpportunity({
        clientName: p.clientName,
        clientEmail: p.clientEmail,
        clientPhone: p.clientPhone,
        company: p.company,
        stage: (p.stage as any) || 'proposal_sent',
        employeeCount: p.employeeCount,
        employeeRangeLabel: p.employeeRangeLabel,
      }),
    onPersistQuoteAndOpportunity: async ({ quote, opportunity }: any) => {
      cachedQuotes.unshift(quote);
      const idx = cachedOpportunities.findIndex((o) => o.id === opportunity.id);
      if (idx !== -1) {
        cachedOpportunities[idx] = opportunity;
      } else {
        cachedOpportunities.unshift(opportunity);
      }
      if (supabase) {
        try {
          await supabase.from('crm_opportunities').upsert({
            id: opportunity.id,
            title: opportunity.title,
            client_name: opportunity.clientName,
            client_email: opportunity.clientEmail,
            company: opportunity.company,
            service_category: opportunity.serviceCategory,
            stage: opportunity.stage,
            value: opportunity.value,
            currency: opportunity.currency,
            probability: opportunity.probability,
            notes: opportunity.notes,
            updated_at: new Date().toISOString(),
          });
        } catch {
          // non-blocking
        }
      }
    },
    onActivateKickoffProject: async ({ quote, phone }: any) => {
      return autoProvisionKickoffProject({
        clientName: quote.clientName,
        clientEmail: quote.clientEmail,
        clientPhone: phone,
        companyName: quote.clientCompany,
        projectTitle: quote.title,
        serviceCategory: quote.serviceCategory,
        totalAmount: quote.total,
        currency: quote.currency,
        quoteNumber: quote.quoteNumber,
      });
    },
    onManagePortalUser: async ({ action, email, fullName, companyName, password, phone }: any) => {
      const normalizedEmail = (email || '').toLowerCase().trim();
      if (action === 'list_users') {
        const total = cachedCrmContacts.length;
        const activeCount = cachedCrmContacts.filter(
          (c) => c.portalAccessStatus !== 'revoked'
        ).length;
        const blockedCount = cachedCrmContacts.filter(
          (c) => c.portalAccessStatus === 'revoked'
        ).length;
        return {
          success: true,
          summary: `Padrón de Usuarios del Portal auditado: ${total} usuarios registrados (${activeCount} activos, ${blockedCount} suspendidos/bloqueados).`,
          users: cachedCrmContacts,
        };
      }

      const idx = cachedCrmContacts.findIndex(
        (c) => c.email.toLowerCase() === normalizedEmail
      );

      if (action === 'block_user') {
        if (idx === -1) {
          return {
            success: false,
            summary: `No se encontró un usuario registrado con el correo ${normalizedEmail} para bloquear.`,
          };
        }
        const updated = {
          ...cachedCrmContacts[idx],
          portalAccessStatus: 'revoked' as const,
          updatedAt: new Date().toISOString(),
        };
        cachedCrmContacts[idx] = updated;
        for (const [tok, sess] of activeClientSessions.entries()) {
          if ((sess.email || '').toLowerCase() === normalizedEmail) {
            activeClientSessions.delete(tok);
          }
        }
        if (supabase) {
          try {
            await supabase
              .from('crm_contacts')
              .update({
                portal_access_status: 'revoked',
                updated_at: updated.updatedAt,
              })
              .eq('id', updated.id);
          } catch {
            // non-blocking
          }
        }
        return {
          success: true,
          summary: `Acceso al Portal de Clientes BLOQUEADO (revoked) y sesiones cerradas para ${updated.fullName} (${updated.email}).`,
          contact: updated,
        };
      }

      if (action === 'activate_user') {
        if (idx === -1) {
          return {
            success: false,
            summary: `No se encontró un usuario registrado con el correo ${normalizedEmail} para reactivar.`,
          };
        }
        const updated = {
          ...cachedCrmContacts[idx],
          portalAccessStatus: 'active' as const,
          updatedAt: new Date().toISOString(),
        };
        cachedCrmContacts[idx] = updated;
        if (supabase) {
          try {
            await supabase
              .from('crm_contacts')
              .update({
                portal_access_status: 'active',
                updated_at: updated.updatedAt,
              })
              .eq('id', updated.id);
          } catch {
            // non-blocking
          }
        }
        return {
          success: true,
          summary: `Acceso al Portal de Clientes HABILITADO (active) para ${updated.fullName} (${updated.email}).`,
          contact: updated,
        };
      }

      if (action === 'reset_password') {
        if (idx === -1) {
          return {
            success: false,
            summary: `No se encontró un usuario registrado con el correo ${normalizedEmail} para blanquear contraseña.`,
          };
        }
        const newPassword = (password || 'cliente2026').trim();
        const updated = {
          ...cachedCrmContacts[idx],
          password: newPassword,
          portalAccessStatus: 'active' as const,
          updatedAt: new Date().toISOString(),
        };
        cachedCrmContacts[idx] = updated;
        if (supabase) {
          try {
            await supabase
              .from('crm_contacts')
              .update({
                password: newPassword,
                portal_access_status: 'active',
                updated_at: updated.updatedAt,
              })
              .eq('id', updated.id);
          } catch {
            // non-blocking
          }
        }
        return {
          success: true,
          summary: `Contraseña de acceso al Portal actualizada (${newPassword}) y cuenta habilitada para ${updated.fullName} (${updated.email}).`,
          contact: updated,
        };
      }

      // action === 'create_user'
      const synced = syncContactAndCompanyFromOpportunity({
        clientName: fullName || 'Usuario Registrado',
        clientEmail: normalizedEmail,
        clientPhone: phone || '',
        company: companyName || 'Contacto Individual',
        stage: 'lead',
      });
      const createdIdx = cachedCrmContacts.findIndex(
        (c) =>
          (synced.contactId && c.id === synced.contactId) ||
          c.email.toLowerCase() === normalizedEmail
      );
      if (createdIdx !== -1) {
        cachedCrmContacts[createdIdx] = {
          ...cachedCrmContacts[createdIdx],
          password: (password || cachedCrmContacts[createdIdx].password || 'cliente2026').trim(),
          portalAccessStatus: 'active' as const,
          updatedAt: new Date().toISOString(),
        };
        const createdUser = cachedCrmContacts[createdIdx];
        if (supabase) {
          try {
            await supabase.from('crm_contacts').upsert({
              id: createdUser.id,
              full_name: createdUser.fullName,
              email: createdUser.email,
              username: createdUser.username,
              password: createdUser.password,
              phone: createdUser.phone || null,
              role_title: createdUser.roleTitle,
              contact_type: createdUser.contactType,
              company_id: createdUser.companyId || null,
              company_name: createdUser.companyName || null,
              portal_access_status: 'active',
              has_active_service: Boolean(createdUser.hasActiveService),
              notes: createdUser.notes || null,
              created_at: createdUser.createdAt,
              updated_at: createdUser.updatedAt,
            });
          } catch {
            // non-blocking
          }
        }
        return {
          success: true,
          summary: `Usuario registrado y habilitado en el Portal de Clientes: ${createdUser.fullName} (${createdUser.email} · Clave: ${createdUser.password}).`,
          contact: createdUser,
        };
      }

      return {
        success: false,
        summary: `No se pudo registrar el usuario ${normalizedEmail}.`,
      };
    },
  };
}

// 13A-2. Admin Autonomous Agent Loop Executor (4-Node StateGraph: Evaluate -> Memory -> Tools -> Verify)
app.post('/api/arn/agent-execute', requireAdminAuth, async (req, res) => {
  const { prompt, employeeCount, stockServiceId, preferredEngine } = req.body || {};
  if (!prompt || !String(prompt).trim()) {
    return res
      .status(400)
      .json({ error: 'Ingresá el objetivo para el Agente Autónomo ARN.' });
  }

  const validEngine: PreferredAiEngine =
    preferredEngine === 'groq' || preferredEngine === 'gemini' ? preferredEngine : 'auto';

  try {
    const result = await runArnAutonomousAgent({
      prompt: String(prompt),
      callerRole: 'admin_arn',
      overrideEmployeeCount: employeeCount ? Number(employeeCount) : undefined,
      preferredStockId: stockServiceId ? String(stockServiceId) : undefined,
      preferredEngine: validEngine,
      aiClient: ai,
      store: buildAdminArnStoreAdapter(),
    });

    const arnNodes = computeArnRelationshipNodes({
      opportunities: cachedOpportunities,
      companies: cachedCrmCompanies,
      contacts: cachedCrmContacts,
      quotes: cachedQuotes,
      projects: cachedClientProjects,
      bookings: cachedClientBookings,
    });

    return res.json({
      ...result,
      arnNodes,
      data: {
        opportunities: cachedOpportunities,
        companies: cachedCrmCompanies,
        contacts: cachedCrmContacts,
        quotes: cachedQuotes,
        payments: cachedPayments,
        serviceStock: cachedServiceStock,
      },
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: err?.message || 'Error ejecutando el ciclo del Agente Autónomo ARN.',
    });
  }
});

// 13A-3. Authenticated Client Portal Autonomous Agent (/api/client-portal/agent-assist)
// Strictly scoped to the logged-in client's account (#portal) — zero public access
app.post('/api/client-portal/agent-assist', async (req, res) => {
  const clientSession = getClientFromRequest(req);
  if (!clientSession) {
    return res.status(401).json({
      success: false,
      error:
        'Acceso exclusivo para usuarios registrados con sesión activa en el Portal de Clientes (#portal).',
    });
  }

  const { prompt, employeeCount, stockServiceId, preferredEngine } = req.body || {};
  if (!prompt || !String(prompt).trim()) {
    return res.status(400).json({
      success: false,
      error: 'Escribí tu consulta o ajuste sobre tu presupuesto 40/40/20 o proyecto.',
    });
  }

  const validEngine: PreferredAiEngine =
    preferredEngine === 'groq' || preferredEngine === 'gemini' ? preferredEngine : 'auto';

  try {
    const result = await runArnAutonomousAgent({
      prompt: String(prompt),
      callerRole: 'authenticated_client',
      authenticatedClient: {
        email: clientSession.email,
        name: clientSession.name,
        company: clientSession.company,
        companyId: clientSession.companyId,
      },
      overrideEmployeeCount: employeeCount ? Number(employeeCount) : undefined,
      preferredStockId: stockServiceId ? String(stockServiceId) : undefined,
      preferredEngine: validEngine,
      aiClient: ai,
      store: {
        ...buildAdminArnStoreAdapter(),
        onPersistQuoteAndOpportunity: async ({ quote, opportunity }) => {
          const existingQIdx = cachedQuotes.findIndex(
            (q) =>
              q.clientEmail.toLowerCase() === clientSession.email.toLowerCase() &&
              q.status !== 'accepted'
          );
          if (existingQIdx !== -1) {
            cachedQuotes[existingQIdx] = quote;
          } else {
            cachedQuotes.unshift(quote);
          }

          const existingOIdx = cachedOpportunities.findIndex((o) => o.id === opportunity.id);
          if (existingOIdx !== -1) {
            cachedOpportunities[existingOIdx] = opportunity;
          } else {
            cachedOpportunities.unshift(opportunity);
          }
        },
        onCreateSupportTicket: (ticket) => {
          cachedSupportTickets.unshift(ticket);
        },
        onCreateBooking: (booking) => {
          cachedClientBookings.unshift(booking);
        },
      },
    });

    const relatedOpportunities = cachedOpportunities.filter(
      (o) => o.clientEmail.toLowerCase() === clientSession.email.toLowerCase()
    );
    const relatedQuotes = cachedQuotes.filter(
      (q) => q.clientEmail.toLowerCase() === clientSession.email.toLowerCase()
    );
    const tickets = cachedSupportTickets.filter(
      (t) => t.clientEmail.toLowerCase() === clientSession.email.toLowerCase()
    );
    const bookings = cachedClientBookings.filter(
      (b) => b.clientEmail.toLowerCase() === clientSession.email.toLowerCase()
    );

    return res.json({
      ...result,
      relatedOpportunities,
      relatedQuotes,
      tickets,
      bookings,
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: err?.message || 'Error al procesar tu solicitud en el Agente del Portal.',
    });
  }
});

// 13A-4. n8n Community Edition (Self-Hosted Docker) Bidirectional Webhook Bridge
app.post('/api/arn/agent-webhook', async (req, res) => {
  if (!isAuthorizedWebhookOrAdmin(req)) {
    return res.status(401).json({
      success: false,
      error: 'Webhook no autorizado. Incluí x-webhook-secret válido o token de administrador.',
    });
  }

  const { prompt, employeeCount, stockServiceId } = req.body || {};
  if (!prompt || !String(prompt).trim()) {
    return res.status(400).json({
      success: false,
      error: 'El payload de n8n requiere un campo "prompt" con la instrucción a ejecutar.',
    });
  }

  const result = await runArnAutonomousAgent({
    prompt: String(prompt),
    callerRole: 'admin_arn',
    overrideEmployeeCount: employeeCount ? Number(employeeCount) : undefined,
    preferredStockId: stockServiceId ? String(stockServiceId) : undefined,
    aiClient: ai,
    store: buildAdminArnStoreAdapter(),
  });

  return res.json(result);
});


// 13B. Admin 1-Click Autonomous Node Action (/api/arn/autopilot)
app.post('/api/arn/autopilot', requireAdminAuth, async (req, res) => {
  const { opportunityId, actionType } = req.body || {};
  const opp = cachedOpportunities.find((o) => o.id === opportunityId);
  if (!opp) {
    return res.status(404).json({ error: 'Nodo de relación no encontrado.' });
  }

  const actionsExecuted: string[] = [];
  let createdQuote: any = null;
  let kickoffProject: any = null;
  let emailResult: any = null;

  if (actionType === 'auto_quote_40_40_20') {
    createdQuote = buildAutonomous404020Quote({
      opportunityId: opp.id,
      clientName: opp.clientName,
      clientEmail: opp.clientEmail,
      companyName: opp.company,
      serviceCategory: opp.serviceCategory,
      title: opp.title,
      totalAmount: opp.value,
      currency: opp.currency || 'USD',
      employeeCount: (opp as any).employeeCount || 5,
      preferredStockId: (opp as any).stockServiceId,
      serviceStock: cachedServiceStock,
      notes: opp.notes,
    });
    cachedQuotes.unshift(createdQuote);
    opp.stage = 'proposal_sent';
    opp.probability = 75;
    opp.linkedQuoteId = createdQuote.quoteNumber;
    opp.updatedAt = new Date().toISOString();

    actionsExecuted.push(
      `Propuesta 40/40/20 (${createdQuote.quoteNumber}) emitida desde Stock ARN y publicada en el Portal del cliente.`
    );

    emailResult = await sendOfficialQuoteEmail({
      quote: createdQuote,
      paymentConfig: cachedPaymentConfig,
    }).catch((err) => ({ success: false, error: err?.message }));
  } else if (actionType === 'auto_kickoff_project') {
    let targetQuote = cachedQuotes.find(
      (q) =>
        q.opportunityId === opp.id ||
        q.quoteNumber === opp.linkedQuoteId ||
        q.clientEmail.toLowerCase() === opp.clientEmail.toLowerCase()
    );
    if (!targetQuote) {
      targetQuote = buildAutonomous404020Quote({
        opportunityId: opp.id,
        clientName: opp.clientName,
        clientEmail: opp.clientEmail,
        companyName: opp.company,
        serviceCategory: opp.serviceCategory,
        title: opp.title,
        totalAmount: opp.value,
        currency: opp.currency || 'USD',
        employeeCount: (opp as any).employeeCount || 5,
        preferredStockId: (opp as any).stockServiceId,
        serviceStock: cachedServiceStock,
      });
      cachedQuotes.unshift(targetQuote);
    }
    targetQuote.status = 'accepted';
    opp.stage = 'won';
    opp.probability = 100;
    opp.linkedQuoteId = targetQuote.quoteNumber;
    opp.updatedAt = new Date().toISOString();

    kickoffProject = await autoProvisionKickoffProject({
      clientName: targetQuote.clientName,
      clientEmail: targetQuote.clientEmail,
      clientPhone: opp.clientPhone,
      companyName: targetQuote.clientCompany,
      projectTitle: targetQuote.title,
      serviceCategory: targetQuote.serviceCategory,
      totalAmount: targetQuote.total,
      currency: targetQuote.currency,
      quoteNumber: targetQuote.quoteNumber,
    });
    createdQuote = targetQuote;
    actionsExecuted.push(
      `Presupuesto ${targetQuote.quoteNumber} aprobado y Proyecto 40/40/20 "${kickoffProject.projectName}" activado en el Portal.`
    );
  } else {
    opp.updatedAt = new Date().toISOString();
    actionsExecuted.push(
      `Seguimiento autónomo registrado y notificado para ${opp.clientName} (${opp.company || 'Contacto Individual'}).`
    );
  }

  return res.json({
    success: true,
    actionsExecuted,
    opportunity: opp,
    quote: createdQuote,
    project: kickoffProject,
    emailResult,
    data: {
      opportunities: cachedOpportunities,
      companies: cachedCrmCompanies,
      contacts: cachedCrmContacts,
      quotes: cachedQuotes,
      payments: cachedPayments,
      serviceStock: cachedServiceStock,
    },
  });
});

// 13C. Client Registration-Gated Conversational Intake (/api/arn/intake)
app.post('/api/arn/intake', async (req, res) => {
  const {
    message,
    contactChannel,
    employeeCount,
    stockServiceId,
    fullName,
    companyName,
    email,
    phone,
    password,
    username,
    sendEmail = false,
  } = req.body || {};

  const resolvedChannel = String(email || contactChannel || '').trim();
  const compositeMessage = [
    fullName ? `Soy ${String(fullName).trim()}` : '',
    companyName ? `de ${String(companyName).trim()}` : '',
    message ? String(message).trim() : '',
  ]
    .filter(Boolean)
    .join(', ');

  if (!compositeMessage && !resolvedChannel) {
    return res
      .status(400)
      .json({ error: 'Completá tus datos de registro y el servicio a presupuestar en tu Portal.' });
  }

  const parsed = await resolveArnCommandWithAi(
    compositeMessage || 'Evaluación de arquitectura y propuesta 40/40/20',
    resolvedChannel,
    employeeCount ? Number(employeeCount) : undefined,
    stockServiceId ? String(stockServiceId) : undefined
  );

  // Override with explicit registration fields if provided
  if (fullName && String(fullName).trim()) {
    parsed.clientName = String(fullName).trim();
  }
  if (companyName && String(companyName).trim()) {
    parsed.companyName = String(companyName).trim();
  }
  if (email && String(email).trim().includes('@')) {
    parsed.clientEmail = String(email).trim().toLowerCase();
  }
  if (phone && String(phone).trim()) {
    parsed.phone = String(phone).trim();
  }

  const cleanPassword = password && String(password).trim() ? String(password).trim() : 'cliente2026';
  const cleanUsername =
    (username && String(username).trim().toLowerCase()) ||
    parsed.clientEmail.split('@')[0].replace(/[^a-z0-9._-]/g, '');

  // 1. Auto-create/update Company & Contact with active Portal credentials
  const { companyId, contactId } = syncContactAndCompanyFromOpportunity({
    clientName: parsed.clientName,
    clientEmail: parsed.clientEmail,
    clientPhone: parsed.phone,
    company: parsed.companyName,
    stage: 'proposal_sent',
    employeeCount: parsed.employeeCount,
    employeeRangeLabel: parsed.employeeRangeLabel,
    password: cleanPassword,
    username: cleanUsername,
  });

  // 2. Create Opportunity in ARN Pipeline
  const oppId = `opp-arn-intake-${Date.now()}`;
  const newOpp: any = {
    id: oppId,
    title: parsed.summaryTitle,
    clientName: parsed.clientName,
    clientEmail: parsed.clientEmail,
    clientPhone: parsed.phone,
    company: parsed.companyName,
    companyId,
    contactId,
    serviceCategory: parsed.serviceCategory,
    stage: 'proposal_sent' as const,
    value: parsed.estimatedValue,
    currency: parsed.currency,
    employeeCount: parsed.employeeCount,
    companyScale: parsed.companyScale,
    employeeRangeLabel: parsed.employeeRangeLabel,
    stockServiceId: parsed.stockServiceId,
    stockServiceCode: parsed.stockServiceCode,
    valueProposition: parsed.valueProposition,
    baseImplementationCost: parsed.baseImplementationCost,
    scaleIncrementCost: parsed.scaleIncrementCost,
    monthlySupportFee: parsed.monthlySupportFee,
    probability: 70,
    notes: `[Registro Portal ARN · Stock ${parsed.stockServiceCode} · ${parsed.employeeRangeLabel}]: ${parsed.extractedNotes}`,
    source: 'portal_registration' as const,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  // 3. Auto-build tailored 40/40/20 Quote querying the ARN Service Stock
  const autoQuote = buildAutonomous404020Quote({
    opportunityId: oppId,
    clientName: parsed.clientName,
    clientEmail: parsed.clientEmail,
    companyName: parsed.companyName,
    serviceCategory: parsed.serviceCategory,
    title: parsed.summaryTitle,
    totalAmount: parsed.estimatedValue,
    currency: parsed.currency,
    employeeCount: parsed.employeeCount,
    preferredStockId: parsed.stockServiceId,
    serviceStock: cachedServiceStock,
    notes: parsed.extractedNotes,
  });

  newOpp.linkedQuoteId = autoQuote.quoteNumber;
  cachedOpportunities.unshift(newOpp);
  cachedQuotes.unshift(autoQuote);

  // Persist ARN intake records (company, hashed contact, opportunity & quote) into Supabase
  if (supabase) {
    try {
      const createdComp = companyId ? cachedCrmCompanies.find((c) => c.id === companyId) : null;
      const createdContact = contactId ? cachedCrmContacts.find((c) => c.id === contactId) : null;
      if (createdContact && createdContact.password && !createdContact.password.startsWith('scrypt$')) {
        createdContact.password = hashPassword(createdContact.password);
      }
      await Promise.all([
        createdComp
          ? supabase.from('crm_companies').upsert({
              id: createdComp.id,
              name: createdComp.name,
              tax_id: createdComp.taxId || null,
              industry: createdComp.industry,
              phone: createdComp.phone || null,
              email: createdComp.email || null,
              location: createdComp.location || 'Argentina',
              tier: createdComp.tier || 'pyme',
              notes: createdComp.notes || null,
              created_at: createdComp.createdAt,
              updated_at: createdComp.updatedAt,
            })
          : Promise.resolve(),
        createdContact
          ? supabase.from('crm_contacts').upsert({
              id: createdContact.id,
              full_name: createdContact.fullName,
              email: createdContact.email,
              username: createdContact.username,
              password: createdContact.password,
              phone: createdContact.phone || null,
              role_title: createdContact.roleTitle,
              contact_type: createdContact.contactType,
              company_id: createdContact.companyId || null,
              company_name: createdContact.companyName || null,
              portal_access_status: createdContact.portalAccessStatus,
              has_active_service: Boolean(createdContact.hasActiveService),
              linked_project_id: createdContact.linkedProjectId || null,
              notes: createdContact.notes || null,
              created_at: createdContact.createdAt,
              updated_at: createdContact.updatedAt,
            })
          : Promise.resolve(),
        supabase.from('crm_opportunities').upsert({
          id: newOpp.id,
          title: newOpp.title,
          client_name: newOpp.clientName,
          client_email: newOpp.clientEmail,
          client_phone: newOpp.clientPhone || null,
          company: newOpp.company || null,
          company_id: newOpp.companyId || null,
          contact_id: newOpp.contactId || null,
          service_category: newOpp.serviceCategory,
          stage: newOpp.stage,
          value: newOpp.value,
          currency: newOpp.currency || 'USD',
          probability: newOpp.probability,
          notes: newOpp.notes || null,
          source: newOpp.source,
          linked_quote_id: newOpp.linkedQuoteId || null,
          created_at: newOpp.createdAt,
          updated_at: newOpp.updatedAt,
        }),
        supabase.from('crm_quotes').upsert({
          id: autoQuote.id,
          quote_number: autoQuote.quoteNumber,
          opportunity_id: autoQuote.opportunityId || null,
          client_name: autoQuote.clientName,
          client_email: autoQuote.clientEmail,
          client_company: autoQuote.clientCompany || null,
          service_category: autoQuote.serviceCategory,
          title: autoQuote.title,
          currency: autoQuote.currency || 'USD',
          items: autoQuote.items || [],
          subtotal: autoQuote.subtotal,
          tax_percent: autoQuote.taxPercent,
          total: autoQuote.total,
          timeline: autoQuote.timeline,
          milestones: autoQuote.milestones || [],
          terms_and_conditions: autoQuote.termsAndConditions || [],
          status: autoQuote.status,
          valid_until: autoQuote.validUntil,
          created_at: autoQuote.createdAt,
          updated_at: autoQuote.updatedAt,
        }),
      ]);
    } catch (err) {
      console.warn('[ARN Intake Supabase Persist] non-blocking:', err);
    }
  }

  // 4. Create signed stateless Client Portal session token
  const token = issueSignedClientToken(parsed.clientEmail);
  const clientSessionObj = {
    id: contactId,
    email: parsed.clientEmail,
    username: cleanUsername,
    name: parsed.clientName,
    company: parsed.companyName,
    companyId,
    role: 'Ejecutivo Registrado ARN',
    contactType:
      parsed.companyName && parsed.companyName !== 'Contacto Individual'
        ? ('corporate_member' as const)
        : ('individual' as const),
    hasActiveService: false,
  };
  activeClientSessions.set(token, {
    ...clientSessionObj,
    expiresAt: Date.now() + 1000 * 60 * 60 * 24 * 7,
  });

  // 5. Only send transactional email if explicitly requested (never auto-fired from public Home intake)
  let emailResult: { success: boolean; error?: string } = {
    success: false,
    error: 'Tratamiento exclusivo en Portal Clientes mediante registro (sin envío automático de correo desde Home).',
  };
  if (sendEmail === true) {
    emailResult = await sendOfficialQuoteEmail({
      quote: autoQuote,
      paymentConfig: cachedPaymentConfig,
      customSubject: `📄 Presupuesto 40/40/20 #${autoQuote.quoteNumber} [${parsed.stockServiceCode} · ${parsed.employeeRangeLabel}] · ${autoQuote.title}`,
    }).catch((err) => ({
      success: false,
      error: err?.message || 'Error al despachar presupuesto por correo.',
    }));
  }

  return res.json({
    success: true,
    token,
    client: clientSessionObj,
    opportunity: newOpp,
    quote: autoQuote,
    parsed,
    emailResult,
    message: `¡Cuenta registrada con éxito, ${parsed.clientName}! Tu presupuesto 40/40/20 #${autoQuote.quoteNumber} ([${parsed.stockServiceCode}] · ${parsed.employeeRangeLabel}) ya está disponible para su tratamiento exclusivo dentro de tu Portal de Clientes.`,
  });
});

// 13D. Resend / Forward ARN Quote to a specific email address (Requires Admin or Authenticated Client Session)
app.post('/api/arn/resend-quote-email', async (req, res) => {
  const adminToken =
    (req.headers['x-admin-token'] as string) ||
    req.headers.authorization?.replace(/^Bearer\s+/i, '');
  const adminSession = resolveAdminSession(adminToken);
  const clientSession = getClientFromRequest(req);

  if (!adminSession && !clientSession) {
    return res.status(401).json({
      success: false,
      error: 'No autorizado. Iniciá sesión en el Portal o Panel Admin para reenviar presupuestos.',
    });
  }

  const { quote, targetEmail } = req.body || {};
  if (!quote || !targetEmail || !/\S+@\S+\.\S+/.test(String(targetEmail).trim())) {
    return res.status(400).json({
      success: false,
      error: 'Ingresá un correo electrónico válido para enviar la copia del presupuesto.',
    });
  }

  const cleanTargetEmail = String(targetEmail).trim().toLowerCase();
  const updatedQuote = {
    ...quote,
    clientEmail: cleanTargetEmail,
  };

  const emailResult = await sendOfficialQuoteEmail({
    quote: updatedQuote,
    paymentConfig: cachedPaymentConfig,
    customSubject: `📄 Presupuesto 40/40/20 #${updatedQuote.quoteNumber} (${updatedQuote.employeeRangeLabel || 'Dotación Base'}) · ${updatedQuote.title}`,
  }).catch((err) => ({
    success: false,
    error: err?.message || 'Error al reenviar el presupuesto por correo.',
  }));

  return res.json({
    success: emailResult.success,
    targetEmail: cleanTargetEmail,
    emailResult,
  });
});

// ==============================================================================
// 14. AUTONOMOUS ARN 24/7 EXECUTIVE AUTOPILOT CONSOLE & N8N/PROXMOX BRIDGE APIs
// ==============================================================================

// 14A. Admin Overview: Metrics, Kill-Switch Config, VIP Queue, Conversations & Logs
app.get('/api/admin/autopilot/overview', requireAdminAuth, async (_req, res) => {
  await hydratePortalAndStockFromSupabase();
  const metrics = computeAutopilotMetrics({
    conversations: cachedAgentConversations,
    escalations: cachedAgentEscalations,
    logs: cachedAgentActivityLogs,
  });
  const pendingFollowUps = evaluateFollowUpCandidates({
    opportunities: cachedOpportunities,
    quotes: cachedQuotes,
    bookings: cachedClientBookings,
  });

  return res.json({
    success: true,
    config: cachedAutopilotConfig,
    metrics,
    escalations: cachedAgentEscalations,
    conversations: cachedAgentConversations.slice(0, 50),
    logs: cachedAgentActivityLogs.slice(0, 80),
    pendingFollowUpsCount: pendingFollowUps.length,
    whatsappStatus: getWhatsAppPublicStatus(),
    emailStatus: getEmailConfigStatus(),
  });
});

// 14B. Admin Update Kill-Switch & Guardrails Config
app.put('/api/admin/autopilot/config', requireAdminAuth, async (req, res) => {
  await hydratePortalAndStockFromSupabase();
  const body = req.body || {};
  const allowedModes = new Set(['autonomous', 'draft_only', 'paused']);

  if (body.channels && typeof body.channels === 'object') {
    (['whatsapp', 'portal_support', 'followup_n8n', 'self_healing'] as const).forEach((ch) => {
      const candidate = body.channels[ch];
      if (allowedModes.has(candidate)) {
        cachedAutopilotConfig.channels[ch] = candidate;
      }
    });
  }

  if (typeof body.dailyDigestTime === 'string' && /^\d{2}:\d{2}$/.test(body.dailyDigestTime)) {
    cachedAutopilotConfig.dailyDigestTime = body.dailyDigestTime;
  }
  if (typeof body.dailyDigestEmail === 'string' && /\S+@\S+\.\S+/.test(body.dailyDigestEmail.trim())) {
    cachedAutopilotConfig.dailyDigestEmail = body.dailyDigestEmail.trim();
  }
  if (typeof body.vipNotificationPhone === 'string') {
    cachedAutopilotConfig.vipNotificationPhone = body.vipNotificationPhone.trim();
  }
  if (Number.isFinite(Number(body.maxAutoQuoteAmountUsd)) && Number(body.maxAutoQuoteAmountUsd) >= 500) {
    cachedAutopilotConfig.maxAutoQuoteAmountUsd = Number(body.maxAutoQuoteAmountUsd);
  }
  if (Number.isFinite(Number(body.selfHealingGraceMinutes)) && Number(body.selfHealingGraceMinutes) >= 1) {
    cachedAutopilotConfig.selfHealingGraceMinutes = Number(body.selfHealingGraceMinutes);
  }
  if (typeof body.autoTranscribeWhatsAppAudio === 'boolean') {
    cachedAutopilotConfig.autoTranscribeWhatsAppAudio = body.autoTranscribeWhatsAppAudio;
  }
  if (typeof body.antiNoShowRemindersEnabled === 'boolean') {
    cachedAutopilotConfig.antiNoShowRemindersEnabled = body.antiNoShowRemindersEnabled;
  }

  await persistAutopilotConfigStore();
  return res.json({ success: true, config: cachedAutopilotConfig });
});

// 14C. Admin VIP Escalation Action (Approve Draft + Send / Resolve / Dismiss)
app.post('/api/admin/autopilot/escalations/:id/action', requireAdminAuth, async (req, res) => {
  await hydratePortalAndStockFromSupabase();
  const { id } = req.params;
  const { action, customReply } = req.body || {};

  const item = cachedAgentEscalations.find((e) => e.id === id);
  if (!item) {
    return res.status(404).json({ success: false, error: 'Escalación VIP no encontrada.' });
  }

  const nowIso = new Date().toISOString();
  let dispatchResult: any = null;

  if (action === 'approve_send') {
    const textToSend = String(customReply || item.draftReply || '').trim();
    if (textToSend && item.clientPhone) {
      dispatchResult = await dispatchWhatsAppMessage({
        toPhone: item.clientPhone,
        recipientName: item.clientName || 'Cliente',
        message: textToSend,
        contextType: 'approved_draft_reply',
      }).catch((err) => ({ success: false, error: err?.message }));
    }
    item.status = 'approved';
    item.resolvedAt = nowIso;
  } else if (action === 'dismiss') {
    item.status = 'dismissed';
    item.resolvedAt = nowIso;
  } else {
    item.status = 'resolved';
    item.resolvedAt = nowIso;
  }

  await persistAutopilotStores();
  return res.json({ success: true, escalation: item, dispatchResult });
});

// 14D. Admin Live Calibration Simulator (Test WhatsApp/Portal agent without sending real WA)
app.post('/api/admin/autopilot/simulate', requireAdminAuth, async (req, res) => {
  await hydratePortalAndStockFromSupabase();
  const { channel = 'whatsapp', senderName = 'Prospecto Simulación', senderPhone = '5491100001111', senderEmail, messageText } =
    req.body || {};

  if (!messageText || !String(messageText).trim()) {
    return res.status(400).json({ success: false, error: 'Ingresá un mensaje para simular el agente.' });
  }

  const decision = await processInboundAutonomousMessage({
    channel: channel === 'portal' ? 'portal' : 'whatsapp',
    externalId: senderPhone,
    senderName: String(senderName),
    senderPhone: String(senderPhone),
    senderEmail: senderEmail ? String(senderEmail) : undefined,
    messageText: String(messageText),
    config: cachedAutopilotConfig,
    store: {
      opportunities: cachedOpportunities,
      contacts: cachedCrmContacts,
      quotes: cachedQuotes,
      projects: cachedClientProjects,
      bookings: cachedClientBookings,
      tickets: cachedSupportTickets,
      serviceStock: cachedServiceStock,
    },
    aiClient: ai,
    groqApiKey: process.env.GROQ_API_KEY,
  });

  return res.json({
    success: true,
    simulation: decision,
  });
});

// 14E. Proxmox + Cloudflare Tunnel + n8n Importable Blueprints Bundle
app.get('/api/admin/autopilot/blueprints', requireAdminAuth, (req, res) => {
  const siteUrl = (req.query.siteUrl as string) || 'https://www.gastonbarea.com';
  const bundle = generateProxmoxAndN8nBlueprints({ siteUrl });
  return res.json({ success: true, bundle });
});

// 14F. n8n Cron Bridge: Commercial Follow-ups (48h / 7d) + Meet Anti No-Show (24h / 2h)
app.post('/api/autopilot/n8n/followups', async (req, res) => {
  if (!isAuthorizedWebhookOrAdmin(req)) {
    return res.status(401).json({ success: false, error: 'No autorizado (x-webhook-secret requerido).' });
  }
  await hydratePortalAndStockFromSupabase();

  const mode = cachedAutopilotConfig.channels.followup_n8n;
  const shouldDispatch = Boolean(req.body?.dispatch) && mode === 'autonomous';
  const candidates = evaluateFollowUpCandidates({
    opportunities: cachedOpportunities,
    quotes: cachedQuotes,
    bookings: cachedClientBookings,
  });

  const executed: Array<{ targetId: string; type: string; dispatched: boolean }> = [];
  const nowIso = new Date().toISOString();
  const DEMO_DOMAINS = [
    '@distribuidorasur.com.ar',
    '@novafintech.io',
    '@logistix.com',
    '@agroinsumos.com.ar',
    '@clinicamedica.org',
    '@example.com',
  ];
  const isDemoSeedContact = (email?: string, phone?: string) => {
    const e = (email || '').toLowerCase();
    const p = (phone || '').replace(/\D/g, '');
    if (DEMO_DOMAINS.some((d) => e.endsWith(d))) return true;
    if (p && (p.includes('5558900') || p.includes('67894321') || p.includes('48291122') || p.endsWith('000000'))) {
      return true;
    }
    return false;
  };

  const dispatchPromises: Array<Promise<void>> = [];
  let dispatchedCount = 0;

  for (const item of candidates) {
    if (mode === 'paused') continue;

    if (item.type === 'mark_cold_21d') {
      const q = cachedQuotes.find((x) => x.id === item.targetId);
      if (q && q.status === 'sent') {
        q.status = 'expired' as any;
        q.updatedAt = nowIso;
      }
      cachedAgentActivityLogs.unshift({
        id: `log-fu-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        channel: 'followup_n8n',
        actionType: item.type,
        targetLabel: `${item.clientName} (${item.referenceCode})`,
        outcome: 'resolved_silently',
        noiseSuppressed: true,
        estimatedMinutesSaved: 5,
        detail: `Presupuesto vencido (>21 días) archivado silenciosamente.`,
        createdAt: nowIso,
      });
      executed.push({ targetId: item.targetId, type: item.type, dispatched: false });
      continue;
    }

    if (shouldDispatch && item.clientPhone && !isDemoSeedContact(item.clientEmail, item.clientPhone) && dispatchedCount < 5) {
      dispatchedCount += 1;
      dispatchPromises.push(
        dispatchWhatsAppMessage({
          toPhone: item.clientPhone,
          recipientName: item.clientName,
          message: item.suggestedMessage,
          contextType: item.type,
        })
          .then(() => {
            cachedAgentActivityLogs.unshift({
              id: `log-fu-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              channel: 'followup_n8n',
              actionType: item.type,
              targetLabel: `${item.clientName} (${item.referenceCode})`,
              outcome: 'resolved_silently',
              noiseSuppressed: true,
              estimatedMinutesSaved: 8,
              detail: `Seguimiento automático (${item.type}) despachado por WhatsApp.`,
              createdAt: nowIso,
            });
            executed.push({ targetId: item.targetId, type: item.type, dispatched: true });
          })
          .catch(() => {})
      );
    } else if (mode === 'draft_only' && !isDemoSeedContact(item.clientEmail, item.clientPhone)) {
      cachedAgentEscalations.unshift({
        id: `esc-fu-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        severity: 'draft',
        reason: 'draft_approval_needed',
        channel: 'followup_n8n',
        title: `Borrador Follow-Up (${item.type}) · ${item.clientName}`,
        summary: `Referencia ${item.referenceCode} (${item.dueSinceHours}h).`,
        suggestedAction: 'Aprobar envío de seguimiento.',
        draftReply: item.suggestedMessage,
        clientName: item.clientName,
        clientPhone: item.clientPhone,
        clientEmail: item.clientEmail,
        status: 'open',
        createdAt: nowIso,
      });
      executed.push({ targetId: item.targetId, type: item.type, dispatched: false });
    }
  }

  if (dispatchPromises.length > 0) {
    await Promise.allSettled(dispatchPromises);
  }

  if (executed.length > 0) {
    await persistAutopilotStores();
  }

  return res.json({
    success: true,
    mode,
    candidatesCount: candidates.length,
    executedCount: executed.length,
    candidates,
  });
});

// 14G. n8n Webhook Bridge: Uptime Kuma Anti-Noise Self-Healing Alert Filter
app.post('/api/autopilot/n8n/self-healing', async (req, res) => {
  if (!isAuthorizedWebhookOrAdmin(req)) {
    return res.status(401).json({ success: false, error: 'No autorizado (x-webhook-secret requerido).' });
  }
  await hydratePortalAndStockFromSupabase();

  const {
    serviceName = 'Servicio Proxmox',
    status = 'down',
    downMinutes = 1,
    errorDetail = '',
  } = req.body || {};

  const evaluation = evaluateSelfHealingAlert({
    serviceName: String(serviceName),
    status: status === 'up' ? 'up' : status === 'degraded' ? 'degraded' : 'down',
    downMinutes: Number(downMinutes) || 1,
    errorDetail: String(errorDetail || ''),
    config: cachedAutopilotConfig,
  });

  const nowIso = new Date().toISOString();
  cachedAgentActivityLogs.unshift({
    ...evaluation.activityLog,
    id: `log-heal-${Date.now()}`,
    createdAt: nowIso,
  });

  if (evaluation.vipEscalation) {
    cachedAgentEscalations.unshift({
      ...evaluation.vipEscalation,
      id: `esc-heal-${Date.now()}`,
      status: 'open',
      createdAt: nowIso,
    });
    if (cachedAutopilotConfig.vipNotificationPhone) {
      await dispatchWhatsAppMessage({
        toPhone: cachedAutopilotConfig.vipNotificationPhone,
        recipientName: 'Gastón Barea (SLA Crítico)',
        message: `🚨 [SLA CRÍTICO SIN AUTO-SANAR]\n${evaluation.vipEscalation.title}\n${evaluation.vipEscalation.summary}`,
        contextType: 'critical_sla_alert',
      }).catch(() => {});
    }
  }

  await persistAutopilotStores();

  return res.json({
    success: true,
    action: evaluation.action,
    escalateVip: evaluation.escalateVip,
    runbookSteps: evaluation.runbookSteps,
  });
});

// 14H. n8n Cron Bridge: Single Daily Executive Digest (08:30 GMT-3)
app.post('/api/autopilot/n8n/daily-digest', async (req, res) => {
  if (!isAuthorizedWebhookOrAdmin(req)) {
    return res.status(401).json({ success: false, error: 'No autorizado (x-webhook-secret requerido).' });
  }
  await hydratePortalAndStockFromSupabase();

  const digest = compileDailyExecutiveDigest({
    conversations: cachedAgentConversations,
    escalations: cachedAgentEscalations,
    logs: cachedAgentActivityLogs,
    bookings: cachedClientBookings,
  });

  let emailResult: any = null;
  if (req.body?.sendEmail !== false) {
    emailResult = await sendExecutiveDigestEmail({
      toEmail: cachedAutopilotConfig.dailyDigestEmail || 'notificaciones@gastonbarea.com',
      subject: digest.subject,
      html: digest.html,
    });
  }

  let whatsappResult: any = null;
  if (req.body?.sendWhatsApp && cachedAutopilotConfig.vipNotificationPhone) {
    whatsappResult = await dispatchWhatsAppMessage({
      toPhone: cachedAutopilotConfig.vipNotificationPhone,
      recipientName: 'Gastón Barea',
      message: digest.plainText,
      contextType: 'daily_executive_digest',
    }).catch((err) => ({ success: false, error: err?.message }));
  }

  return res.json({
    success: true,
    subject: digest.subject,
    plainText: digest.plainText,
    emailResult,
    whatsappResult,
  });
});

async function startServer() {
  const isProduction = process.env.NODE_ENV === 'production';

  if (!isProduction) {
    let viteMiddleware: any = null;
    const vitePkg = 'vite';
    const viteReady = import(vitePkg)
      .then(({ createServer: createViteServer }) =>
        createViteServer({
          server: { middlewareMode: true },
          appType: 'spa',
        })
      )
      .then((vite) => {
        viteMiddleware = vite.middlewares;
        return viteMiddleware;
      })
      .catch((err) => {
        console.error('Error initializing Vite dev middleware:', err);
        return null;
      });

    app.use(async (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path === '/health') {
        return next();
      }
      const mw = viteMiddleware || (await viteReady);
      if (mw) {
        return mw(req, res, next);
      }
      next();
    });
  } else {
    // Serve static files in production
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/')) {
        return res.status(404).json({ error: 'Endpoint API no encontrado' });
      }
      res.sendFile(path.join(distPath, 'index.html'), (err) => {
        if (err) {
          res.status(200).json({
            status: 'online',
            service: 'GASTONBAREA.COM API & Worker Service',
            health: '/api/health',
          });
        }
      });
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running at http://0.0.0.0:${PORT} (env: ${process.env.NODE_ENV || 'development'})`);
  });
}

if (!process.env.VERCEL) {
  startServer();
}

export { app };
export default app;


