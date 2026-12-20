using System;
using System.Collections.Generic;
using System.Net;
using System.Net.Http;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace RelayAgent.Shared
{
    // Validate Relay's response before reporting connectivity or interpreting a job.
    public static class AgentProtocol
    {
        public static string ConnectionStatusPath(string agentId)
        {
            return "/api/agents/" + Uri.EscapeDataString(agentId);
        }

        public static bool IsAutomaticServiceStartType(string scQcOutput)
        {
            if (string.IsNullOrWhiteSpace(scQcOutput))
            {
                return false;
            }

            var match = Regex.Match(scQcOutput, @"START_TYPE\s*:\s*(\d+)\s+(\S+)", RegexOptions.IgnoreCase);
            if (!match.Success)
            {
                return false;
            }

            var code = match.Groups[1].Value;
            var mode = match.Groups[2].Value;
            return string.Equals(code, "2", StringComparison.Ordinal) ||
                   mode.StartsWith("AUTO", StringComparison.OrdinalIgnoreCase);
        }

        public static bool ShouldStartMinimized(string[] args)
        {
            if (args == null || args.Length == 0)
            {
                return false;
            }

            foreach (var arg in args)
            {
                if (string.Equals(arg, "--minimized", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(arg, "--tray", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return false;
        }

        public static async Task ValidateHeartbeatAsync(HttpResponseMessage response, string agentId)
        {
            EnsureSuccessful(response, "Heartbeat");
            var data = await ReadObjectAsync(response, "Heartbeat");
            object ok;
            if (!data.TryGetValue("ok", out ok) || !(ok is bool) || !(bool)ok || !HasAgent(data, agentId))
            {
                throw UnexpectedResponse(response, "Heartbeat");
            }
        }

        public static async Task ValidateAcknowledgementAsync(HttpResponseMessage response, string operation)
        {
            EnsureSuccessful(response, operation);
            var data = await ReadObjectAsync(response, operation);
            object ok;
            if (!data.TryGetValue("ok", out ok) || !(ok is bool) || !(bool)ok)
            {
                throw UnexpectedResponse(response, operation);
            }
        }

        // A first-time Agent has no heartbeat yet. This response still proves that
        // the token and Agent ID were authenticated by the Relay API.
        public static async Task<bool> ValidateConnectionAsync(HttpResponseMessage response, string agentId)
        {
            if (response.StatusCode == HttpStatusCode.NotFound)
            {
                var missing = await ReadObjectAsync(response, "Connection test");
                object error;
                if (missing.TryGetValue("error", out error) &&
                    string.Equals(error as string, "Agent has not checked in", StringComparison.Ordinal))
                {
                    return false;
                }
            }

            EnsureSuccessful(response, "Connection test");
            var data = await ReadObjectAsync(response, "Connection test");
            if (!HasAgent(data, agentId))
            {
                throw UnexpectedResponse(response, "Connection test");
            }
            return true;
        }

        public static async Task<T> ReadJobAsync<T>(HttpResponseMessage response) where T : class
        {
            EnsureSuccessful(response, "Job polling");
            if (response.StatusCode == HttpStatusCode.NoContent)
            {
                return null;
            }

            var data = await ReadObjectAsync(response, "Job polling");
            object jobId;
            if (!data.TryGetValue("jobId", out jobId) || string.IsNullOrWhiteSpace(jobId as string))
            {
                throw UnexpectedResponse(response, "Job polling");
            }

            try
            {
                return new JavaScriptSerializer().ConvertToType<T>(data);
            }
            catch (Exception ex) when (ex is ArgumentException || ex is InvalidOperationException || ex is FormatException)
            {
                throw UnexpectedResponse(response, "Job polling");
            }
        }

        private static bool HasAgent(IDictionary<string, object> data, string agentId)
        {
            object agent;
            object actualId;
            var fields = data.TryGetValue("agent", out agent) ? agent as IDictionary<string, object> : null;
            return fields != null && fields.TryGetValue("agentId", out actualId) &&
                string.Equals(actualId as string, agentId, StringComparison.OrdinalIgnoreCase);
        }

        private static void EnsureSuccessful(HttpResponseMessage response, string operation)
        {
            if (response.IsSuccessStatusCode) return;
            var hint = response.StatusCode == HttpStatusCode.Unauthorized || response.StatusCode == HttpStatusCode.Forbidden
                ? " Check the Agent token, Agent ID, and account permissions."
                : " Check the Relay URL and server status.";
            throw new HttpRequestException(operation + " returned HTTP " + (int)response.StatusCode + "." + hint);
        }

        private static async Task<IDictionary<string, object>> ReadObjectAsync(HttpResponseMessage response, string operation)
        {
            var mediaType = response.Content == null || response.Content.Headers.ContentType == null
                ? null : response.Content.Headers.ContentType.MediaType;
            if (string.IsNullOrWhiteSpace(mediaType) ||
                !(mediaType.Equals("application/json", StringComparison.OrdinalIgnoreCase) ||
                  mediaType.EndsWith("+json", StringComparison.OrdinalIgnoreCase)))
            {
                throw UnexpectedResponse(response, operation);
            }

            try
            {
                var body = await response.Content.ReadAsStringAsync();
                var data = new JavaScriptSerializer().DeserializeObject(body) as IDictionary<string, object>;
                if (data != null) return data;
            }
            catch (Exception ex) when (ex is ArgumentException || ex is InvalidOperationException || ex is FormatException)
            {
                // Do not put response bodies (which may contain credentials) in the log.
            }
            throw UnexpectedResponse(response, operation);
        }

        private static InvalidOperationException UnexpectedResponse(HttpResponseMessage response, string operation)
        {
            var mediaType = response.Content == null || response.Content.Headers.ContentType == null
                ? "missing" : response.Content.Headers.ContentType.MediaType;
            return new InvalidOperationException(operation + " received an unexpected response (HTTP " +
                (int)response.StatusCode + ", Content-Type " + mediaType + "). " +
                "Check that Relay URL is the Relay server's base address, without /mcp or /api, " +
                "and that no proxy or login page is intercepting the connection.");
        }
    }
}
