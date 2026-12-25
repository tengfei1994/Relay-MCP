using RelayAgent.Shared;
using System;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace RelayAgent.Client
{
    // The device secret stays in this process. Pairing requests and their
    // replies must not enter the command/HTTP audit payloads.
    internal sealed class AgentPairingClient : IDisposable
    {
        private readonly HttpClient _client;
        private readonly JavaScriptSerializer _serializer = new JavaScriptSerializer();
        private string _secret;

        internal sealed class Reply
        {
            public string code { get; set; }
            public string deviceSecret { get; set; }
            public string state { get; set; }
            public string token { get; set; }
            public string agentId { get; set; }
            public int intervalSeconds { get; set; }
        }

        public static Uri BaseAddress(string url)
        {
            Uri address;
            if (!Uri.TryCreate((url ?? "").Trim(), UriKind.Absolute, out address) ||
                (address.Scheme != Uri.UriSchemeHttps && address.Scheme != Uri.UriSchemeHttp) ||
                !string.IsNullOrEmpty(address.UserInfo) || !string.IsNullOrEmpty(address.Query) ||
                !string.IsNullOrEmpty(address.Fragment) || address.AbsolutePath != "/")
                throw new InvalidOperationException("Enter the Relay base URL, for example https://relay.example.com, without /api or /mcp.");
            return address;
        }

        public AgentPairingClient(Uri relay, HttpMessageHandler handler = null)
        {
            _client = new HttpClient(handler ?? new HttpClientHandler { AllowAutoRedirect = false })
            {
                BaseAddress = relay,
                Timeout = TimeSpan.FromSeconds(15),
                MaxResponseContentBufferSize = 32768
            };
        }

        private async Task<Reply> PostAsync(string action, object payload, CancellationToken cancellation)
        {
            using (var content = new StringContent(_serializer.Serialize(payload), Encoding.UTF8, "application/json"))
            using (var response = await _client.PostAsync("/api/agent-pairings/" + action, content, cancellation))
            {
                if (response.StatusCode == HttpStatusCode.Gone)
                    throw new InvalidOperationException("Code expired, cancelled or used. Get a new code and continue setup for the same server.");
                if ((int)response.StatusCode == 429)
                    throw new InvalidOperationException("Too many pairing attempts. Please try again in one minute.");
                if (response.StatusCode == HttpStatusCode.Forbidden)
                    throw new InvalidOperationException("The account or server changed. Check access and pair again.");
                if ((int)response.StatusCode >= 500) throw new HttpRequestException("Relay is unavailable.");
                if (!response.IsSuccessStatusCode || response.Content.Headers.ContentType == null ||
                    response.Content.Headers.ContentType.MediaType != "application/json")
                    throw new InvalidOperationException("Pairing unavailable. Check the base URL and update Relay, or use manual setup.");
                var json = await response.Content.ReadAsStringAsync();
                try { return _serializer.Deserialize<Reply>(json) ?? new Reply(); }
                catch (Exception) { throw new InvalidOperationException("Unexpected pairing response from Relay."); }
            }
        }

        public async Task<Reply> PairAsync(Action<string> displayCode, CancellationToken cancellation)
        {
            var start = await PostAsync("start", new { machine = Environment.MachineName }, cancellation);
            if (!Regex.IsMatch(start.code ?? "", @"^[A-Z2-9]{4}-[A-Z2-9]{4}$") ||
                !Regex.IsMatch(start.deviceSecret ?? "", @"^[a-zA-Z0-9_-]{43}$"))
                throw new InvalidOperationException("Invalid pairing response from Relay.");
            _secret = start.deviceSecret;
            displayCode(start.code);
            var interval = Math.Max(3, Math.Min(10, start.intervalSeconds));
            var timer = System.Diagnostics.Stopwatch.StartNew();
            while (timer.Elapsed < TimeSpan.FromMinutes(10))
            {
                await Task.Delay(TimeSpan.FromSeconds(interval), cancellation);
                Reply result;
                try { result = await PostAsync("poll", new { deviceSecret = _secret }, cancellation); }
                catch (HttpRequestException) { continue; }
                catch (TaskCanceledException) when (!cancellation.IsCancellationRequested) { continue; }
                if (result.state == "pending") continue;
                if (result.state != "approved" || string.IsNullOrWhiteSpace(result.agentId) ||
                    result.agentId.Length > 120 || Regex.IsMatch(result.agentId, @"[\r\n]") ||
                    !Regex.IsMatch(result.token ?? "", @"^[\w-]+\.[\w-]+\.[\w-]+$"))
                    throw new InvalidOperationException("Invalid agent credentials. Start pairing again.");
                _secret = null;
                return result;
            }
            throw new InvalidOperationException("Pairing timed out. Get a new code.");
        }

        public async Task<bool> HasCheckedInAsync(Reply approval, CancellationToken cancellation)
        {
            using (var request = new HttpRequestMessage(HttpMethod.Get, AgentProtocol.ConnectionStatusPath(approval.agentId)))
            {
                request.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", approval.token);
                using (var response = await _client.SendAsync(request, cancellation))
                {
                    if (response.StatusCode == HttpStatusCode.Unauthorized || response.StatusCode == HttpStatusCode.Forbidden)
                        throw new InvalidOperationException("Relay no longer accepts this credential. Check server access and pair again.");
                    return await AgentProtocol.ValidateConnectionAsync(response, approval.agentId);
                }
            }
        }

        public async Task CancelAsync()
        {
            if (_secret == null) return;
            using (var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3)))
            {
                try { await PostAsync("cancel", new { deviceSecret = _secret }, timeout.Token); }
                catch (Exception) { /* An unreachable request expires on Relay after ten minutes. */ }
            }
        }

        public void Dispose()
        {
            _secret = null;
            _client.Dispose();
        }
    }
}
