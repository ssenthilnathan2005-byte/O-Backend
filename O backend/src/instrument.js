require("dotenv").config();
const Sentry = require("@sentry/node");

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.NODE_ENV || "production",
  beforeBreadcrumb(crumb) {
    return crumb.category === "console" ? null : crumb;
  },
  beforeSend(event) {
    delete event.user;
    if (event.request) {
      delete event.request.data;
      delete event.request.cookies;
      delete event.request.query_string;
      delete event.request.headers;
    }
    return event;
  },
});
