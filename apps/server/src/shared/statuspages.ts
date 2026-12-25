// Status pages: settings, the public payload and the public page's translations. Shared by the server
// and the web app (no Node-only imports).
import type { IncidentImpact, IncidentStatus } from './types';

export type PublicState = 'operational' | 'degraded' | 'partial_outage' | 'major_outage' | 'maintenance' | 'unknown';
export type StatusPageAccess = 'public' | 'password' | 'sso' | 'ip';
export type ComponentAudience = 'public' | 'internal';
export type ThemeMode = 'dark' | 'light' | 'auto';
export type SubscriberType = 'email' | 'webhook' | 'slack' | 'sms';
export type SubscriberStatus = 'pending' | 'active' | 'unsubscribed' | 'disabled';
export type DomainStatus = 'none' | 'pending' | 'verified' | 'failed';
export type DeliveryStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'skipped';
export type MaintenanceStatus = 'scheduled' | 'in_progress' | 'completed';
export type StatusEventKind =
  | 'incident.created'
  | 'incident.updated'
  | 'incident.resolved'
  | 'maintenance.scheduled'
  | 'maintenance.reminder'
  | 'maintenance.started'
  | 'maintenance.completed'
  | 'test';

export const SUBSCRIBER_TYPES: SubscriberType[] = ['email', 'sms', 'webhook', 'slack'];
export const STATUS_PAGE_ACCESS: StatusPageAccess[] = ['public', 'password', 'sso', 'ip'];

export interface StatusPageTheme {
  logoUrl?: string;
  faviconUrl?: string;
  /** Hex color for links, buttons and the header accent. */
  brandColor?: string;
  mode?: ThemeMode;
  customCss?: string;
  hideBranding?: boolean;
  homepageUrl?: string;
  supportUrl?: string;
}

export interface StatusPageSubscriptions {
  email: boolean;
  sms: boolean;
  webhook: boolean;
  slack: boolean;
  rss: boolean;
  /** Notifications per subscriber per hour; the rest are logged as skipped. */
  maxPerHour: number;
}

export const DEFAULT_SUBSCRIPTIONS: StatusPageSubscriptions = { email: true, sms: false, webhook: true, slack: true, rss: true, maxPerHour: 20 };

export interface StatusPageOptions {
  showUptime: boolean;
  showResponseTime: boolean;
  /** Also show maintenance windows that cover a component's monitors without being announced. */
  autoMaintenance: boolean;
}

export const DEFAULT_OPTIONS: StatusPageOptions = { showUptime: true, showResponseTime: true, autoMaintenance: true };

/** Another company's Statuspage-compatible page whose status a component mirrors. */
export interface ExternalSource {
  /** Base URL of the page (https://www.githubstatus.com) or its /api/v2/summary.json. */
  url: string;
  /** Component on that page to follow; empty follows the page's overall indicator. */
  componentName?: string;
}

/** Optional fields a status page component carries next to the shared StatusComponent. */
export interface ComponentExtras {
  group?: string;
  audience?: ComponentAudience;
  external?: ExternalSource | null;
}

// ------------------------------------------------------------------ public payload

export interface PublicDayIncident {
  id: string;
  title: string;
  impact: IncidentImpact;
}

export interface PublicDay {
  day: string;
  uptime: number | null;
  downChecks: number;
  incidents: PublicDayIncident[];
}

export interface PublicComponent {
  id: string;
  name: string;
  description: string;
  group: string;
  status: PublicState;
  uptime: number | null;
  internal: boolean;
  /** Set for third-party components: where the status comes from. */
  external: { url: string; name: string | null; checkedAt: string | null } | null;
  hasMetrics: boolean;
  days: PublicDay[];
}

export interface PublicIncidentUpdate {
  id: string;
  status: IncidentStatus;
  message: string;
  createdAt: string;
}

export interface PublicIncidentView {
  id: string;
  title: string;
  status: IncidentStatus;
  impact: IncidentImpact;
  componentIds: string[];
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  updates: PublicIncidentUpdate[];
}

export interface PublicMaintenanceView {
  id: string;
  title: string;
  description: string;
  status: MaintenanceStatus;
  startsAt: string | null;
  endsAt: string | null;
  componentIds: string[];
}

export interface PublicViewer {
  signedIn: boolean;
  /** Sees internal components (signed in, SSO page, or an allowlisted network). */
  internal: boolean;
  canEdit: boolean;
  pageId: string | null;
}

export interface PublicStatusPayload {
  slug: string;
  title: string;
  description: string;
  footer: string;
  url: string;
  overall: PublicState;
  /** Uptime of every monitor on the page over 90 days. */
  uptime: number | null;
  components: PublicComponent[];
  activeIncidents: PublicIncidentView[];
  recentIncidents: PublicIncidentView[];
  maintenance: PublicMaintenanceView[];
  completedMaintenance: PublicMaintenanceView[];
  theme: StatusPageTheme;
  locale: StatusLocale;
  strings: Partial<Record<StatusStringKey, string>>;
  subscriptions: Omit<StatusPageSubscriptions, 'maxPerHour'>;
  options: Pick<StatusPageOptions, 'showUptime' | 'showResponseTime'>;
  access: StatusPageAccess;
  viewer: PublicViewer;
  generatedAt: string;
}

export interface PublicHistoryPayload {
  incidents: PublicIncidentView[];
  maintenance: PublicMaintenanceView[];
  page: number;
  hasMore: boolean;
}

export interface PublicMetricsPayload {
  componentId: string;
  range: '24h' | '7d' | '30d' | '90d';
  points: Array<{ t: string; avg: number | null; max: number | null }>;
}

// ------------------------------------------------------------------ translations

export const STATUS_LOCALES = { en: 'English', es: 'Español', fr: 'Français', de: 'Deutsch', pt: 'Português' } as const;
export type StatusLocale = keyof typeof STATUS_LOCALES;
export const isStatusLocale = (v: unknown): v is StatusLocale => typeof v === 'string' && v in STATUS_LOCALES;

const EN = {
  'overall.operational': 'All systems operational',
  'overall.degraded': 'Some systems are degraded',
  'overall.partial_outage': 'Partial system outage',
  'overall.major_outage': 'Major system outage',
  'overall.maintenance': 'Maintenance in progress',
  'overall.unknown': 'Status unknown',
  'state.operational': 'Operational',
  'state.degraded': 'Degraded performance',
  'state.partial_outage': 'Partial outage',
  'state.major_outage': 'Major outage',
  'state.maintenance': 'Under maintenance',
  'state.unknown': 'No data',
  'incident.investigating': 'Investigating',
  'incident.identified': 'Identified',
  'incident.monitoring': 'Monitoring',
  'incident.resolved': 'Resolved',
  'impact.none': 'No impact',
  'impact.minor': 'Minor',
  'impact.major': 'Major',
  'impact.critical': 'Critical',
  'maintenance.scheduled': 'Scheduled',
  'maintenance.in_progress': 'In progress',
  'maintenance.completed': 'Completed',
  'section.components': 'System status',
  'section.maintenance': 'Scheduled maintenance',
  'section.pastIncidents': 'Past incidents',
  'section.completedMaintenance': 'Completed maintenance',
  'section.responseTime': 'Response time',
  'uptime.title': 'Uptime over the past {days} days',
  'uptime.daysAgo': '{days} days ago',
  'uptime.today': 'Today',
  'uptime.noData': 'No data',
  'uptime.value': '{value}% uptime',
  'uptime.overall': '{value}% uptime over the past 90 days',
  'uptime.downChecks': '{count} failed checks',
  'uptime.noIncidents': 'No incidents',
  'past.none': 'No incidents in the last 14 days.',
  'history.link': 'Incident history',
  'history.title': 'Incident history',
  'history.empty': 'No incidents reported.',
  'history.older': 'Older incidents',
  'history.newer': 'Newer incidents',
  'nav.back': 'Back to current status',
  'incident.affected': 'Affected',
  'incident.duration': 'Lasted {duration}',
  'incident.ongoing': 'Ongoing for {duration}',
  'incident.notFound': 'This incident could not be found.',
  'incident.permalink': 'Link to this incident',
  'responseTime.avg': 'Average',
  'responseTime.max': 'Slowest',
  'responseTime.none': 'No response time data yet.',
  'subscribe.button': 'Subscribe to updates',
  'subscribe.title': 'Subscribe to updates',
  'subscribe.description': 'Get notified when we create, update or resolve an incident, or schedule maintenance.',
  'subscribe.email': 'Email',
  'subscribe.sms': 'SMS',
  'subscribe.webhook': 'Webhook',
  'subscribe.slack': 'Slack',
  'subscribe.rss': 'RSS',
  'subscribe.emailLabel': 'Email address',
  'subscribe.phoneLabel': 'Mobile number',
  'subscribe.webhookLabel': 'Webhook URL',
  'subscribe.slackLabel': 'Slack incoming webhook URL',
  'subscribe.components': 'Notify me about',
  'subscribe.allComponents': 'All components',
  'subscribe.submit': 'Subscribe',
  'subscribe.checkEmail': 'Almost done: check your inbox and confirm your subscription.',
  'subscribe.checkSms': 'Almost done: open the confirmation link we sent by SMS.',
  'subscribe.active': 'You are subscribed.',
  'subscribe.secret': 'Signing secret (shown once): requests carry an HMAC-SHA256 signature in X-Opsvorn-Signature.',
  'subscribe.manage': 'Manage this subscription',
  'subscribe.feeds': 'Follow incidents and maintenance in any feed reader.',
  'confirm.title': 'Confirm your subscription',
  'confirm.body': 'Confirm that you want to receive updates from {page}.',
  'confirm.button': 'Confirm subscription',
  'confirm.done': 'Your subscription is confirmed.',
  'manage.title': 'Your subscription',
  'manage.save': 'Save preferences',
  'manage.saved': 'Preferences saved.',
  'manage.unsubscribe': 'Unsubscribe',
  'manage.unsubscribed': 'You are unsubscribed and will not receive further updates.',
  'manage.resubscribe': 'Subscribe again',
  'manage.invalid': 'This link is invalid or no longer active.',
  'access.password.title': 'This status page is protected',
  'access.password.body': 'Enter the password you were given to continue.',
  'access.password.placeholder': 'Password',
  'access.password.submit': 'Unlock',
  'access.sso.title': 'Sign in to view this status page',
  'access.sso.body': 'This page is available to signed-in members of the team.',
  'access.sso.button': 'Sign in',
  'access.ip.title': 'Not available from your network',
  'access.ip.body': 'This status page is only available from approved networks.',
  'footer.poweredBy': 'Powered by',
  'footer.updated': 'Updated {time}',
  'footer.support': 'Contact support',
  'footer.home': 'Visit website',
  'footer.language': 'Language',
  'viewer.internal': 'Signed in: you also see internal components.',
  'viewer.public': 'Viewing the page as the public sees it.',
  'viewer.asPublic': 'View as public',
  'viewer.asInternal': 'Show internal',
  'viewer.edit': 'Edit page',
  'notFound.title': 'Status page not found',
  'notFound.body': 'Check the address, or ask the page owner for a new link.',
  'internal.badge': 'Internal',
  'thirdParty.badge': 'Third party',
};

export type StatusStringKey = keyof typeof EN;
export type StatusStrings = Record<StatusStringKey, string>;
export const STATUS_STRING_KEYS = Object.keys(EN) as StatusStringKey[];

const ES: StatusStrings = {
  'overall.operational': 'Todos los sistemas operativos',
  'overall.degraded': 'Algunos sistemas están degradados',
  'overall.partial_outage': 'Interrupción parcial del sistema',
  'overall.major_outage': 'Interrupción grave del sistema',
  'overall.maintenance': 'Mantenimiento en curso',
  'overall.unknown': 'Estado desconocido',
  'state.operational': 'Operativo',
  'state.degraded': 'Rendimiento degradado',
  'state.partial_outage': 'Interrupción parcial',
  'state.major_outage': 'Interrupción grave',
  'state.maintenance': 'En mantenimiento',
  'state.unknown': 'Sin datos',
  'incident.investigating': 'Investigando',
  'incident.identified': 'Identificado',
  'incident.monitoring': 'Supervisando',
  'incident.resolved': 'Resuelto',
  'impact.none': 'Sin impacto',
  'impact.minor': 'Menor',
  'impact.major': 'Grave',
  'impact.critical': 'Crítico',
  'maintenance.scheduled': 'Programado',
  'maintenance.in_progress': 'En curso',
  'maintenance.completed': 'Completado',
  'section.components': 'Estado del sistema',
  'section.maintenance': 'Mantenimiento programado',
  'section.pastIncidents': 'Incidentes anteriores',
  'section.completedMaintenance': 'Mantenimiento completado',
  'section.responseTime': 'Tiempo de respuesta',
  'uptime.title': 'Disponibilidad en los últimos {days} días',
  'uptime.daysAgo': 'Hace {days} días',
  'uptime.today': 'Hoy',
  'uptime.noData': 'Sin datos',
  'uptime.value': '{value}% de disponibilidad',
  'uptime.overall': '{value}% de disponibilidad en los últimos 90 días',
  'uptime.downChecks': '{count} comprobaciones fallidas',
  'uptime.noIncidents': 'Sin incidentes',
  'past.none': 'Sin incidentes en los últimos 14 días.',
  'history.link': 'Historial de incidentes',
  'history.title': 'Historial de incidentes',
  'history.empty': 'No se han registrado incidentes.',
  'history.older': 'Incidentes anteriores',
  'history.newer': 'Incidentes más recientes',
  'nav.back': 'Volver al estado actual',
  'incident.affected': 'Afectados',
  'incident.duration': 'Duró {duration}',
  'incident.ongoing': 'En curso desde hace {duration}',
  'incident.notFound': 'No se encontró este incidente.',
  'incident.permalink': 'Enlace a este incidente',
  'responseTime.avg': 'Promedio',
  'responseTime.max': 'Más lento',
  'responseTime.none': 'Todavía no hay datos de tiempo de respuesta.',
  'subscribe.button': 'Suscribirse a las novedades',
  'subscribe.title': 'Suscribirse a las novedades',
  'subscribe.description': 'Recibe un aviso cuando creemos, actualicemos o resolvamos un incidente, o programemos un mantenimiento.',
  'subscribe.email': 'Correo',
  'subscribe.sms': 'SMS',
  'subscribe.webhook': 'Webhook',
  'subscribe.slack': 'Slack',
  'subscribe.rss': 'RSS',
  'subscribe.emailLabel': 'Correo electrónico',
  'subscribe.phoneLabel': 'Número de móvil',
  'subscribe.webhookLabel': 'URL del webhook',
  'subscribe.slackLabel': 'URL del webhook entrante de Slack',
  'subscribe.components': 'Avisarme sobre',
  'subscribe.allComponents': 'Todos los componentes',
  'subscribe.submit': 'Suscribirse',
  'subscribe.checkEmail': 'Casi listo: revisa tu bandeja de entrada y confirma la suscripción.',
  'subscribe.checkSms': 'Casi listo: abre el enlace de confirmación que te enviamos por SMS.',
  'subscribe.active': 'Estás suscrito.',
  'subscribe.secret': 'Secreto de firma (se muestra una vez): las peticiones llevan una firma HMAC-SHA256 en X-Opsvorn-Signature.',
  'subscribe.manage': 'Gestionar esta suscripción',
  'subscribe.feeds': 'Sigue los incidentes y mantenimientos en cualquier lector de feeds.',
  'confirm.title': 'Confirma tu suscripción',
  'confirm.body': 'Confirma que quieres recibir novedades de {page}.',
  'confirm.button': 'Confirmar suscripción',
  'confirm.done': 'Tu suscripción está confirmada.',
  'manage.title': 'Tu suscripción',
  'manage.save': 'Guardar preferencias',
  'manage.saved': 'Preferencias guardadas.',
  'manage.unsubscribe': 'Cancelar suscripción',
  'manage.unsubscribed': 'Has cancelado la suscripción y no recibirás más novedades.',
  'manage.resubscribe': 'Volver a suscribirse',
  'manage.invalid': 'Este enlace no es válido o ya no está activo.',
  'access.password.title': 'Esta página de estado está protegida',
  'access.password.body': 'Introduce la contraseña que te dieron para continuar.',
  'access.password.placeholder': 'Contraseña',
  'access.password.submit': 'Desbloquear',
  'access.sso.title': 'Inicia sesión para ver esta página de estado',
  'access.sso.body': 'Esta página está disponible para los miembros del equipo con sesión iniciada.',
  'access.sso.button': 'Iniciar sesión',
  'access.ip.title': 'No disponible desde tu red',
  'access.ip.body': 'Esta página de estado solo está disponible desde redes autorizadas.',
  'footer.poweredBy': 'Con la tecnología de',
  'footer.updated': 'Actualizado {time}',
  'footer.support': 'Contactar con soporte',
  'footer.home': 'Visitar el sitio web',
  'footer.language': 'Idioma',
  'viewer.internal': 'Sesión iniciada: también ves los componentes internos.',
  'viewer.public': 'Viendo la página como la ve el público.',
  'viewer.asPublic': 'Ver como público',
  'viewer.asInternal': 'Mostrar internos',
  'viewer.edit': 'Editar página',
  'notFound.title': 'Página de estado no encontrada',
  'notFound.body': 'Comprueba la dirección o pide un nuevo enlace al responsable de la página.',
  'internal.badge': 'Interno',
  'thirdParty.badge': 'Terceros',
};

const FR: StatusStrings = {
  'overall.operational': 'Tous les systèmes sont opérationnels',
  'overall.degraded': 'Certains systèmes sont dégradés',
  'overall.partial_outage': 'Panne partielle du système',
  'overall.major_outage': 'Panne majeure du système',
  'overall.maintenance': 'Maintenance en cours',
  'overall.unknown': 'État inconnu',
  'state.operational': 'Opérationnel',
  'state.degraded': 'Performances dégradées',
  'state.partial_outage': 'Panne partielle',
  'state.major_outage': 'Panne majeure',
  'state.maintenance': 'En maintenance',
  'state.unknown': 'Aucune donnée',
  'incident.investigating': 'En cours d’analyse',
  'incident.identified': 'Identifié',
  'incident.monitoring': 'Sous surveillance',
  'incident.resolved': 'Résolu',
  'impact.none': 'Aucun impact',
  'impact.minor': 'Mineur',
  'impact.major': 'Majeur',
  'impact.critical': 'Critique',
  'maintenance.scheduled': 'Planifiée',
  'maintenance.in_progress': 'En cours',
  'maintenance.completed': 'Terminée',
  'section.components': 'État des systèmes',
  'section.maintenance': 'Maintenance planifiée',
  'section.pastIncidents': 'Incidents passés',
  'section.completedMaintenance': 'Maintenances terminées',
  'section.responseTime': 'Temps de réponse',
  'uptime.title': 'Disponibilité sur les {days} derniers jours',
  'uptime.daysAgo': 'Il y a {days} jours',
  'uptime.today': 'Aujourd’hui',
  'uptime.noData': 'Aucune donnée',
  'uptime.value': '{value} % de disponibilité',
  'uptime.overall': '{value} % de disponibilité sur les 90 derniers jours',
  'uptime.downChecks': '{count} vérifications en échec',
  'uptime.noIncidents': 'Aucun incident',
  'past.none': 'Aucun incident au cours des 14 derniers jours.',
  'history.link': 'Historique des incidents',
  'history.title': 'Historique des incidents',
  'history.empty': 'Aucun incident signalé.',
  'history.older': 'Incidents plus anciens',
  'history.newer': 'Incidents plus récents',
  'nav.back': 'Retour à l’état actuel',
  'incident.affected': 'Concernés',
  'incident.duration': 'Durée : {duration}',
  'incident.ongoing': 'En cours depuis {duration}',
  'incident.notFound': 'Cet incident est introuvable.',
  'incident.permalink': 'Lien vers cet incident',
  'responseTime.avg': 'Moyenne',
  'responseTime.max': 'Plus lent',
  'responseTime.none': 'Pas encore de données de temps de réponse.',
  'subscribe.button': 'S’abonner aux mises à jour',
  'subscribe.title': 'S’abonner aux mises à jour',
  'subscribe.description': 'Soyez prévenu lorsque nous créons, mettons à jour ou résolvons un incident, ou planifions une maintenance.',
  'subscribe.email': 'E-mail',
  'subscribe.sms': 'SMS',
  'subscribe.webhook': 'Webhook',
  'subscribe.slack': 'Slack',
  'subscribe.rss': 'RSS',
  'subscribe.emailLabel': 'Adresse e-mail',
  'subscribe.phoneLabel': 'Numéro de mobile',
  'subscribe.webhookLabel': 'URL du webhook',
  'subscribe.slackLabel': 'URL du webhook entrant Slack',
  'subscribe.components': 'Me prévenir pour',
  'subscribe.allComponents': 'Tous les composants',
  'subscribe.submit': 'S’abonner',
  'subscribe.checkEmail': 'Presque terminé : consultez votre boîte de réception pour confirmer l’abonnement.',
  'subscribe.checkSms': 'Presque terminé : ouvrez le lien de confirmation envoyé par SMS.',
  'subscribe.active': 'Vous êtes abonné.',
  'subscribe.secret': 'Secret de signature (affiché une seule fois) : les requêtes portent une signature HMAC-SHA256 dans X-Opsvorn-Signature.',
  'subscribe.manage': 'Gérer cet abonnement',
  'subscribe.feeds': 'Suivez les incidents et les maintenances dans votre lecteur de flux.',
  'confirm.title': 'Confirmez votre abonnement',
  'confirm.body': 'Confirmez que vous souhaitez recevoir les mises à jour de {page}.',
  'confirm.button': 'Confirmer l’abonnement',
  'confirm.done': 'Votre abonnement est confirmé.',
  'manage.title': 'Votre abonnement',
  'manage.save': 'Enregistrer les préférences',
  'manage.saved': 'Préférences enregistrées.',
  'manage.unsubscribe': 'Se désabonner',
  'manage.unsubscribed': 'Vous êtes désabonné et ne recevrez plus de mises à jour.',
  'manage.resubscribe': 'Se réabonner',
  'manage.invalid': 'Ce lien n’est pas valide ou n’est plus actif.',
  'access.password.title': 'Cette page d’état est protégée',
  'access.password.body': 'Saisissez le mot de passe qui vous a été communiqué pour continuer.',
  'access.password.placeholder': 'Mot de passe',
  'access.password.submit': 'Déverrouiller',
  'access.sso.title': 'Connectez-vous pour voir cette page d’état',
  'access.sso.body': 'Cette page est réservée aux membres de l’équipe connectés.',
  'access.sso.button': 'Se connecter',
  'access.ip.title': 'Indisponible depuis votre réseau',
  'access.ip.body': 'Cette page d’état n’est accessible que depuis des réseaux autorisés.',
  'footer.poweredBy': 'Propulsé par',
  'footer.updated': 'Mis à jour {time}',
  'footer.support': 'Contacter le support',
  'footer.home': 'Visiter le site',
  'footer.language': 'Langue',
  'viewer.internal': 'Connecté : vous voyez aussi les composants internes.',
  'viewer.public': 'Vous voyez la page comme le public.',
  'viewer.asPublic': 'Voir comme le public',
  'viewer.asInternal': 'Afficher les internes',
  'viewer.edit': 'Modifier la page',
  'notFound.title': 'Page d’état introuvable',
  'notFound.body': 'Vérifiez l’adresse ou demandez un nouveau lien au responsable de la page.',
  'internal.badge': 'Interne',
  'thirdParty.badge': 'Tiers',
};

const DE: StatusStrings = {
  'overall.operational': 'Alle Systeme betriebsbereit',
  'overall.degraded': 'Einige Systeme sind beeinträchtigt',
  'overall.partial_outage': 'Teilweiser Systemausfall',
  'overall.major_outage': 'Schwerer Systemausfall',
  'overall.maintenance': 'Wartung läuft',
  'overall.unknown': 'Status unbekannt',
  'state.operational': 'Betriebsbereit',
  'state.degraded': 'Eingeschränkte Leistung',
  'state.partial_outage': 'Teilausfall',
  'state.major_outage': 'Schwerer Ausfall',
  'state.maintenance': 'In Wartung',
  'state.unknown': 'Keine Daten',
  'incident.investigating': 'Wird untersucht',
  'incident.identified': 'Ursache gefunden',
  'incident.monitoring': 'Wird beobachtet',
  'incident.resolved': 'Behoben',
  'impact.none': 'Keine Auswirkung',
  'impact.minor': 'Gering',
  'impact.major': 'Erheblich',
  'impact.critical': 'Kritisch',
  'maintenance.scheduled': 'Geplant',
  'maintenance.in_progress': 'Läuft',
  'maintenance.completed': 'Abgeschlossen',
  'section.components': 'Systemstatus',
  'section.maintenance': 'Geplante Wartung',
  'section.pastIncidents': 'Vergangene Vorfälle',
  'section.completedMaintenance': 'Abgeschlossene Wartungen',
  'section.responseTime': 'Antwortzeit',
  'uptime.title': 'Verfügbarkeit der letzten {days} Tage',
  'uptime.daysAgo': 'Vor {days} Tagen',
  'uptime.today': 'Heute',
  'uptime.noData': 'Keine Daten',
  'uptime.value': '{value} % Verfügbarkeit',
  'uptime.overall': '{value} % Verfügbarkeit in den letzten 90 Tagen',
  'uptime.downChecks': '{count} fehlgeschlagene Prüfungen',
  'uptime.noIncidents': 'Keine Vorfälle',
  'past.none': 'Keine Vorfälle in den letzten 14 Tagen.',
  'history.link': 'Vorfallsverlauf',
  'history.title': 'Vorfallsverlauf',
  'history.empty': 'Keine Vorfälle gemeldet.',
  'history.older': 'Ältere Vorfälle',
  'history.newer': 'Neuere Vorfälle',
  'nav.back': 'Zurück zum aktuellen Status',
  'incident.affected': 'Betroffen',
  'incident.duration': 'Dauer: {duration}',
  'incident.ongoing': 'Seit {duration}',
  'incident.notFound': 'Dieser Vorfall wurde nicht gefunden.',
  'incident.permalink': 'Link zu diesem Vorfall',
  'responseTime.avg': 'Durchschnitt',
  'responseTime.max': 'Langsamste',
  'responseTime.none': 'Noch keine Antwortzeiten vorhanden.',
  'subscribe.button': 'Updates abonnieren',
  'subscribe.title': 'Updates abonnieren',
  'subscribe.description': 'Werden Sie benachrichtigt, wenn wir einen Vorfall melden, aktualisieren oder beheben oder eine Wartung planen.',
  'subscribe.email': 'E-Mail',
  'subscribe.sms': 'SMS',
  'subscribe.webhook': 'Webhook',
  'subscribe.slack': 'Slack',
  'subscribe.rss': 'RSS',
  'subscribe.emailLabel': 'E-Mail-Adresse',
  'subscribe.phoneLabel': 'Mobilnummer',
  'subscribe.webhookLabel': 'Webhook-URL',
  'subscribe.slackLabel': 'URL des eingehenden Slack-Webhooks',
  'subscribe.components': 'Benachrichtigen über',
  'subscribe.allComponents': 'Alle Komponenten',
  'subscribe.submit': 'Abonnieren',
  'subscribe.checkEmail': 'Fast geschafft: Bitte bestätigen Sie das Abonnement über die E-Mail in Ihrem Postfach.',
  'subscribe.checkSms': 'Fast geschafft: Öffnen Sie den Bestätigungslink aus der SMS.',
  'subscribe.active': 'Sie haben abonniert.',
  'subscribe.secret': 'Signaturschlüssel (wird nur einmal angezeigt): Anfragen tragen eine HMAC-SHA256-Signatur in X-Opsvorn-Signature.',
  'subscribe.manage': 'Dieses Abonnement verwalten',
  'subscribe.feeds': 'Verfolgen Sie Vorfälle und Wartungen in jedem Feedreader.',
  'confirm.title': 'Abonnement bestätigen',
  'confirm.body': 'Bestätigen Sie, dass Sie Updates von {page} erhalten möchten.',
  'confirm.button': 'Abonnement bestätigen',
  'confirm.done': 'Ihr Abonnement ist bestätigt.',
  'manage.title': 'Ihr Abonnement',
  'manage.save': 'Einstellungen speichern',
  'manage.saved': 'Einstellungen gespeichert.',
  'manage.unsubscribe': 'Abbestellen',
  'manage.unsubscribed': 'Sie haben abbestellt und erhalten keine weiteren Updates.',
  'manage.resubscribe': 'Erneut abonnieren',
  'manage.invalid': 'Dieser Link ist ungültig oder nicht mehr aktiv.',
  'access.password.title': 'Diese Statusseite ist geschützt',
  'access.password.body': 'Geben Sie das Passwort ein, das Sie erhalten haben.',
  'access.password.placeholder': 'Passwort',
  'access.password.submit': 'Entsperren',
  'access.sso.title': 'Melden Sie sich an, um diese Statusseite zu sehen',
  'access.sso.body': 'Diese Seite ist für angemeldete Teammitglieder verfügbar.',
  'access.sso.button': 'Anmelden',
  'access.ip.title': 'Aus Ihrem Netzwerk nicht verfügbar',
  'access.ip.body': 'Diese Statusseite ist nur aus freigegebenen Netzwerken erreichbar.',
  'footer.poweredBy': 'Bereitgestellt von',
  'footer.updated': 'Aktualisiert {time}',
  'footer.support': 'Support kontaktieren',
  'footer.home': 'Website besuchen',
  'footer.language': 'Sprache',
  'viewer.internal': 'Angemeldet: Sie sehen auch interne Komponenten.',
  'viewer.public': 'Sie sehen die Seite wie die Öffentlichkeit.',
  'viewer.asPublic': 'Öffentliche Ansicht',
  'viewer.asInternal': 'Interne anzeigen',
  'viewer.edit': 'Seite bearbeiten',
  'notFound.title': 'Statusseite nicht gefunden',
  'notFound.body': 'Prüfen Sie die Adresse oder bitten Sie die verantwortliche Person um einen neuen Link.',
  'internal.badge': 'Intern',
  'thirdParty.badge': 'Drittanbieter',
};

const PT: StatusStrings = {
  'overall.operational': 'Todos os sistemas operacionais',
  'overall.degraded': 'Alguns sistemas estão degradados',
  'overall.partial_outage': 'Interrupção parcial do sistema',
  'overall.major_outage': 'Interrupção grave do sistema',
  'overall.maintenance': 'Manutenção em andamento',
  'overall.unknown': 'Status desconhecido',
  'state.operational': 'Operacional',
  'state.degraded': 'Desempenho degradado',
  'state.partial_outage': 'Interrupção parcial',
  'state.major_outage': 'Interrupção grave',
  'state.maintenance': 'Em manutenção',
  'state.unknown': 'Sem dados',
  'incident.investigating': 'Investigando',
  'incident.identified': 'Identificado',
  'incident.monitoring': 'Monitorando',
  'incident.resolved': 'Resolvido',
  'impact.none': 'Sem impacto',
  'impact.minor': 'Menor',
  'impact.major': 'Grave',
  'impact.critical': 'Crítico',
  'maintenance.scheduled': 'Agendada',
  'maintenance.in_progress': 'Em andamento',
  'maintenance.completed': 'Concluída',
  'section.components': 'Status do sistema',
  'section.maintenance': 'Manutenção agendada',
  'section.pastIncidents': 'Incidentes anteriores',
  'section.completedMaintenance': 'Manutenções concluídas',
  'section.responseTime': 'Tempo de resposta',
  'uptime.title': 'Disponibilidade nos últimos {days} dias',
  'uptime.daysAgo': 'Há {days} dias',
  'uptime.today': 'Hoje',
  'uptime.noData': 'Sem dados',
  'uptime.value': '{value}% de disponibilidade',
  'uptime.overall': '{value}% de disponibilidade nos últimos 90 dias',
  'uptime.downChecks': '{count} verificações com falha',
  'uptime.noIncidents': 'Sem incidentes',
  'past.none': 'Nenhum incidente nos últimos 14 dias.',
  'history.link': 'Histórico de incidentes',
  'history.title': 'Histórico de incidentes',
  'history.empty': 'Nenhum incidente registrado.',
  'history.older': 'Incidentes mais antigos',
  'history.newer': 'Incidentes mais recentes',
  'nav.back': 'Voltar ao status atual',
  'incident.affected': 'Afetados',
  'incident.duration': 'Durou {duration}',
  'incident.ongoing': 'Em andamento há {duration}',
  'incident.notFound': 'Este incidente não foi encontrado.',
  'incident.permalink': 'Link para este incidente',
  'responseTime.avg': 'Média',
  'responseTime.max': 'Mais lento',
  'responseTime.none': 'Ainda não há dados de tempo de resposta.',
  'subscribe.button': 'Assinar atualizações',
  'subscribe.title': 'Assinar atualizações',
  'subscribe.description': 'Seja avisado quando criarmos, atualizarmos ou resolvermos um incidente, ou agendarmos uma manutenção.',
  'subscribe.email': 'E-mail',
  'subscribe.sms': 'SMS',
  'subscribe.webhook': 'Webhook',
  'subscribe.slack': 'Slack',
  'subscribe.rss': 'RSS',
  'subscribe.emailLabel': 'Endereço de e-mail',
  'subscribe.phoneLabel': 'Número de celular',
  'subscribe.webhookLabel': 'URL do webhook',
  'subscribe.slackLabel': 'URL do webhook de entrada do Slack',
  'subscribe.components': 'Avisar sobre',
  'subscribe.allComponents': 'Todos os componentes',
  'subscribe.submit': 'Assinar',
  'subscribe.checkEmail': 'Quase lá: confira sua caixa de entrada e confirme a assinatura.',
  'subscribe.checkSms': 'Quase lá: abra o link de confirmação que enviamos por SMS.',
  'subscribe.active': 'Sua assinatura está ativa.',
  'subscribe.secret': 'Segredo de assinatura (exibido uma vez): as requisições levam uma assinatura HMAC-SHA256 em X-Opsvorn-Signature.',
  'subscribe.manage': 'Gerenciar esta assinatura',
  'subscribe.feeds': 'Acompanhe incidentes e manutenções em qualquer leitor de feeds.',
  'confirm.title': 'Confirme sua assinatura',
  'confirm.body': 'Confirme que deseja receber atualizações de {page}.',
  'confirm.button': 'Confirmar assinatura',
  'confirm.done': 'Sua assinatura está confirmada.',
  'manage.title': 'Sua assinatura',
  'manage.save': 'Salvar preferências',
  'manage.saved': 'Preferências salvas.',
  'manage.unsubscribe': 'Cancelar assinatura',
  'manage.unsubscribed': 'Sua assinatura foi cancelada e você não receberá mais atualizações.',
  'manage.resubscribe': 'Assinar novamente',
  'manage.invalid': 'Este link é inválido ou não está mais ativo.',
  'access.password.title': 'Esta página de status é protegida',
  'access.password.body': 'Digite a senha que você recebeu para continuar.',
  'access.password.placeholder': 'Senha',
  'access.password.submit': 'Desbloquear',
  'access.sso.title': 'Entre para ver esta página de status',
  'access.sso.body': 'Esta página está disponível para membros da equipe conectados.',
  'access.sso.button': 'Entrar',
  'access.ip.title': 'Indisponível na sua rede',
  'access.ip.body': 'Esta página de status só está disponível em redes autorizadas.',
  'footer.poweredBy': 'Desenvolvido com',
  'footer.updated': 'Atualizado {time}',
  'footer.support': 'Falar com o suporte',
  'footer.home': 'Visitar o site',
  'footer.language': 'Idioma',
  'viewer.internal': 'Conectado: você também vê os componentes internos.',
  'viewer.public': 'Vendo a página como o público vê.',
  'viewer.asPublic': 'Ver como público',
  'viewer.asInternal': 'Mostrar internos',
  'viewer.edit': 'Editar página',
  'notFound.title': 'Página de status não encontrada',
  'notFound.body': 'Verifique o endereço ou peça um novo link ao responsável pela página.',
  'internal.badge': 'Interno',
  'thirdParty.badge': 'Terceiros',
};

export const STATUS_STRINGS: Record<StatusLocale, StatusStrings> = { en: EN, es: ES, fr: FR, de: DE, pt: PT };

/** Translator for a locale with the page's own overrides; `{name}` placeholders are filled from vars. */
export function statusTranslator(locale: string, overrides: Partial<Record<string, string>> = {}) {
  const dict = STATUS_STRINGS[isStatusLocale(locale) ? locale : 'en'];
  return (key: StatusStringKey, vars: Record<string, string | number> = {}): string => {
    const template = overrides[key]?.trim() || dict[key] || EN[key] || key;
    return template.replace(/\{(\w+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m));
  };
}
