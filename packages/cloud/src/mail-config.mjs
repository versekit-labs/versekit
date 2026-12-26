const variables = {
  host: "HIFABU_SMTP_HOST",
  user: "HIFABU_SMTP_USER",
  password: "HIFABU_SMTP_PASSWORD",
  from: "HIFABU_MAIL_FROM",
};

// 只填一部分时只报变量名，不带已填的值，结果可以直接写进日志。
export function readMailConfig(env = process.env) {
  const config = {};
  const missing = [];
  for (const [key, name] of Object.entries(variables)) {
    const value = env[name] ?? "";
    if (!value.trim()) missing.push(name);
    else config[key] = key === "password" ? value : value.trim();
  }
  if (missing.length === Object.keys(variables).length) return { status: "off" };
  if (missing.length) return { status: "invalid", missing };
  return { status: "ready", config };
}
