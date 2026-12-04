// Settings for the Stream2Scale mentorship site. Everything here is public by design.
window.SUPERIOR = {
  // Applications go into Stockroom (stockroominc.com) through this Supabase project. The anon key only
  // allows what the database's rules allow: this site can submit an application and nothing else.
  supabaseUrl: 'https://dxkwoxgdnzkxypkxxmxz.supabase.co',
  supabaseAnonKey: 'sb_publishable_e0Min1pslLMVn-41i3KrbA_LU4n2pSC',
  // The website form's name, as set in Stockroom → Reports → Applications.
  formKey: 'superior-mentorship',

  // Optional. A scheduling link (Calendly, Cal.com, ...) shown after someone applies, so they can book
  // their strategy call straight away. Leave empty to show "we'll be in touch" instead.
  bookingUrl: '',

  // Optional. The line in the bar at the top of every page. Leave empty to hide the bar.
  // Only say "spots left" if it is true.
  announcement: 'Now taking applications for Q1 2027. We work with a small number of sellers each quarter.',

  // Optional ad and analytics tracking. Paste an ID to switch one on; leave empty to leave it off.
  tiktokPixelId: '',
  metaPixelId: '',
  googleAnalyticsId: ''
};
