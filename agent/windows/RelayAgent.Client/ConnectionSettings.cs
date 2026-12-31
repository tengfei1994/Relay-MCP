using RelayAgent.Shared;
using System;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;

namespace RelayAgent.Client
{
    internal static class ConnectionSettings
    {
        // Null means the field is still protected. An explicit empty edit must
        // reach validation rather than silently restoring the old credential.
        public static AgentConfig Read(AgentConfig saved, string editedUrl, string editedToken,
            string agentId, string pollSeconds, bool auditEnabled, bool auditPayloads, string retentionDays)
        {
            return new AgentConfig
            {
                RelayUrl = editedUrl == null ? saved.RelayUrl : editedUrl.Trim(),
                Token = editedToken == null ? saved.Token : editedToken.Trim(),
                AgentId = agentId.Trim(),
                PollSeconds = ReadInteger(pollSeconds, 10, 2, 120),
                AuditEnabled = auditEnabled,
                AuditLogPayloads = auditPayloads,
                AuditRetentionDays = ReadInteger(retentionDays, 14, 1, 365)
            };
        }

        public static async Task<string> TestAsync(AgentConfig config, HttpClient client)
        {
            config.Validate();
            using (var request = new HttpRequestMessage(HttpMethod.Get,
                config.RelayUrl.TrimEnd('/') + AgentProtocol.ConnectionStatusPath(config.AgentId)))
            {
                request.Headers.Add("Authorization", "Bearer " + AgentConfig.NormalizeToken(config.Token));
                request.Headers.Add("X-Relay-Agent-Id", config.AgentId);
                using (var response = await HttpAuditStore.SendAsync(client, request, config, "", CancellationToken.None))
                {
                    var hasHeartbeat = await AgentProtocol.ValidateConnectionAsync(response, config.AgentId);
                    return hasHeartbeat
                        ? "Relay authentication succeeded. Agent has checked in."
                        : "Relay authentication succeeded. Agent has not checked in yet; start the service.";
                }
            }
        }

        public static int ReadInteger(
            string value,
            int fallback,
            int minimum,
            int maximum)
        {
            int parsed;
            return int.TryParse(value, out parsed)
                ? Clamp(parsed, minimum, maximum)
                : fallback;
        }

        public static int Clamp(int value, int minimum, int maximum)
        {
            return Math.Max(minimum, Math.Min(value, maximum));
        }

    }
}
