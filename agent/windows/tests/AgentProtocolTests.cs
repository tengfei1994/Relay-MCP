using RelayAgent.Shared;
using RelayAgent.Client;
using System;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

internal static class AgentProtocolTests
{
    private sealed class PairingFixture : HttpMessageHandler
    {
        public bool Cancelled;
        public bool Expired;
        public bool CheckedIn;
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellation)
        {
            if (request.RequestUri.AbsolutePath == "/api/agents/win-test")
            {
                Require(request.Method == HttpMethod.Get && request.Headers.Authorization.ToString() == "Bearer header.payload.signature",
                    "Confirm check-in using the new credential.");
                return CheckedIn
                    ? Response(HttpStatusCode.OK, "{\"agent\":{\"agentId\":\"win-test\"}}", "application/json")
                    : Response(HttpStatusCode.NotFound, "{\"error\":\"Agent has not checked in\"}", "application/json");
            }
            var body = await request.Content.ReadAsStringAsync();
            Require(request.Method == HttpMethod.Post && string.IsNullOrEmpty(request.RequestUri.Query), "Use POST bodies for pairing.");
            var secret = new string('A', 43);
            switch (request.RequestUri.AbsolutePath)
            {
                case "/api/agent-pairings/start":
                    Require(body.Contains(Environment.MachineName), "Missing computer name.");
                    return Response(HttpStatusCode.Created, "{\"deviceSecret\":\"" + secret + "\",\"code\":\"ABCD-2345\",\"intervalSeconds\":3}", "application/json");
                case "/api/agent-pairings/poll":
                    Require(body.Contains(secret) && !body.Contains("ABCD"), "Poll with the private device secret.");
                    if (Expired) return Response(HttpStatusCode.Gone, "response-secret", "text/plain");
                    return Response(HttpStatusCode.OK, "{\"state\":\"approved\",\"agentId\":\"win-test\",\"token\":\"header.payload.signature\"}", "application/json");
                case "/api/agent-pairings/cancel":
                    Cancelled = body.Contains(secret);
                    return Response(HttpStatusCode.OK, "{\"ok\":true}", "application/json");
                default: throw new Exception("Unexpected pairing request.");
            }
        }
    }

    private static async Task CheckPairing()
    {
        var relay = AgentPairingClient.BaseAddress("https://relay.example.com/");
        await ExpectFailure(() => { AgentPairingClient.BaseAddress("https://relay.example.com/mcp"); return Task.CompletedTask; }, "base URL");
        var connection = new PairingFixture();
        using (var client = new AgentPairingClient(relay, connection))
        {
            string displayed = null;
            var result = await client.PairAsync(code => displayed = code, CancellationToken.None);
            Require(displayed == "ABCD-2345" && result.agentId == "win-test" && result.token == "header.payload.signature", "Pairing response lost.");
            Require(!await client.HasCheckedInAsync(result, CancellationToken.None), "Pending agent shown as online.");
            connection.CheckedIn = true;
            Require(await client.HasCheckedInAsync(result, CancellationToken.None), "New heartbeat not detected.");
        }
        var fixture = new PairingFixture();
        using (var client = new AgentPairingClient(relay, fixture))
        using (var cancel = new CancellationTokenSource())
        {
            try { await client.PairAsync(code => cancel.Cancel(), cancel.Token); throw new Exception("Cancellation ignored."); }
            catch (OperationCanceledException) { await client.CancelAsync(); }
            Require(fixture.Cancelled, "Cancel must invalidate the device request.");
        }
        using (var client = new AgentPairingClient(relay, new PairingFixture { Expired = true }))
            await ExpectFailure(() => client.PairAsync(code => { }, CancellationToken.None), "expired");
    }

    private sealed class Job
    {
        public string jobId { get; set; }
        public string kind { get; set; }
        public int timeoutMs { get; set; }
        public Payload payload { get; set; }
    }

    private sealed class Payload
    {
        public string command { get; set; }
    }

    private static HttpResponseMessage Response(HttpStatusCode status, string content, string type)
    {
        var response = new HttpResponseMessage(status);
        if (content != null) response.Content = new StringContent(content, Encoding.UTF8, type);
        return response;
    }

    private static async Task ExpectFailure(Func<Task> operation, string expected)
    {
        try { await operation(); }
        catch (Exception ex)
        {
            if (ex.Message.IndexOf(expected, StringComparison.OrdinalIgnoreCase) < 0)
                throw new Exception("Expected error containing '" + expected + "', received: " + ex.Message);
            if (ex.Message.Contains("response-secret"))
                throw new Exception("An error exposed the response body.");
            return;
        }
        throw new Exception("Expected failure containing '" + expected + "'.");
    }

    private static void Require(bool condition, string message)
    {
        if (!condition) throw new Exception(message);
    }

    private static async Task RunAsync()
    {
        await CheckPairing();
        var saved = new AgentConfig { RelayUrl = "https://relay.example/", Token = "Bearer header.payload.signature" };
        var settings = ConnectionSettings.Read(saved, null, null, " win-test ", "0", false, false, "999");
        Require(settings.PollSeconds == 2 && settings.AuditRetentionDays == 365, "Bound numeric settings.");
        var handler = new PairingFixture();
        using (var client = new HttpClient(handler))
        {
            Require((await ConnectionSettings.TestAsync(settings, client)).Contains("not checked in yet"), "Await first heartbeat.");
            handler.CheckedIn = true;
            Require((await ConnectionSettings.TestAsync(settings, client)).Contains("has checked in."), "Report online status.");
            var empty = ConnectionSettings.Read(saved, null, " ", "win-test", "", false, false, "");
            Require(empty.PollSeconds == 10 && empty.AuditRetentionDays == 14, "Restore numeric defaults.");
            await ExpectFailure(() => ConnectionSettings.TestAsync(empty, client), "Agent token is required");
            Require(saved.Token.StartsWith("Bearer "), "Do not mutate saved credentials during connection tests.");
        }
        Require(AgentProtocol.ConnectionStatusPath("agent one/2") == "/api/agents/agent%20one%2F2",
            "Connection testing must use the non-claiming status endpoint and escape the Agent ID.");

        using (var response = Response(HttpStatusCode.NoContent, null, null))
            Require(await AgentProtocol.ReadJobAsync<Job>(response) == null, "204 must mean no job.");

        using (var response = Response(HttpStatusCode.OK,
            "{\"jobId\":\"job-1\",\"kind\":\"exec\",\"timeoutMs\":9000,\"payload\":{\"command\":\"echo ok\"}}", "application/json"))
        {
            var job = await AgentProtocol.ReadJobAsync<Job>(response);
            Require(job.jobId == "job-1" && job.kind == "exec" && job.timeoutMs == 9000 &&
                job.payload != null && job.payload.command == "echo ok", "A valid job must be preserved.");
        }

        using (var response = Response(HttpStatusCode.OK, "<html>response-secret</html>", "text/html"))
            await ExpectFailure(() => AgentProtocol.ReadJobAsync<Job>(response), "Content-Type text/html");
        using (var response = Response(HttpStatusCode.OK, "response-secret", "application/json"))
            await ExpectFailure(() => AgentProtocol.ReadJobAsync<Job>(response), "unexpected response");
        using (var response = Response(HttpStatusCode.OK, "{}", "application/json"))
            await ExpectFailure(() => AgentProtocol.ReadJobAsync<Job>(response), "unexpected response");
        using (var response = Response(HttpStatusCode.Unauthorized, "{\"error\":\"response-secret\"}", "application/json"))
            await ExpectFailure(() => AgentProtocol.ReadJobAsync<Job>(response), "Agent token");

        using (var response = Response(HttpStatusCode.OK,
            "{\"ok\":true,\"agent\":{\"agentId\":\"FIXTURE-AGENT\"}}", "application/json"))
            await AgentProtocol.ValidateHeartbeatAsync(response, "fixture-agent");
        using (var response = Response(HttpStatusCode.OK, "<html>response-secret</html>", "text/html"))
            await ExpectFailure(() => AgentProtocol.ValidateHeartbeatAsync(response, "FIXTURE-AGENT"), "Relay URL");
        using (var response = Response(HttpStatusCode.OK, "{\"ok\":true}", "application/json"))
            await ExpectFailure(() => AgentProtocol.ValidateHeartbeatAsync(response, "FIXTURE-AGENT"), "unexpected response");

        using (var response = Response(HttpStatusCode.OK, "{\"ok\":true}", "application/json"))
            await AgentProtocol.ValidateAcknowledgementAsync(response, "Job result");
        using (var response = Response(HttpStatusCode.OK, "<html>response-secret</html>", "text/html"))
            await ExpectFailure(() => AgentProtocol.ValidateAcknowledgementAsync(response, "Job result"), "Content-Type text/html");

        using (var response = Response(HttpStatusCode.OK,
            "{\"agent\":{\"agentId\":\"FIXTURE-AGENT\"}}", "application/json"))
            Require(await AgentProtocol.ValidateConnectionAsync(response, "fixture-agent"), "Known Agent should have checked in.");
        using (var response = Response(HttpStatusCode.NotFound,
            "{\"error\":\"Agent has not checked in\"}", "application/json"))
            Require(!await AgentProtocol.ValidateConnectionAsync(response, "FIXTURE-AGENT"), "New Agent should authenticate without a heartbeat.");
        using (var response = Response(HttpStatusCode.NotFound,
            "{\"error\":\"other\"}", "application/json"))
            await ExpectFailure(() => AgentProtocol.ValidateConnectionAsync(response, "FIXTURE-AGENT"), "HTTP 404");
        using (var response = Response(HttpStatusCode.OK,
            "{\"agent\":{\"agentId\":\"other\"}}", "application/json"))
            await ExpectFailure(() => AgentProtocol.ValidateConnectionAsync(response, "FIXTURE-AGENT"), "unexpected response");
        using (var response = Response(HttpStatusCode.OK, "<html>response-secret</html>", "text/html"))
            await ExpectFailure(() => AgentProtocol.ValidateConnectionAsync(response, "FIXTURE-AGENT"), "Content-Type text/html");
        using (var response = Response(HttpStatusCode.Unauthorized,
            "{\"error\":\"response-secret\"}", "application/json"))
            await ExpectFailure(() => AgentProtocol.ValidateConnectionAsync(response, "FIXTURE-AGENT"), "HTTP 401");

        Require(AgentProtocol.IsAutomaticServiceStartType("        START_TYPE         : 2   AUTO_START"),
            "Standard AUTO_START must be recognized as automatic.");
        Require(AgentProtocol.IsAutomaticServiceStartType("        START_TYPE         : 2   AUTO_START  (DELAYED)"),
            "Delayed AUTO_START must be recognized as automatic.");
        Require(!AgentProtocol.IsAutomaticServiceStartType("        START_TYPE         : 3   DEMAND_START"),
            "DEMAND_START must not be treated as automatic.");
        Require(!AgentProtocol.IsAutomaticServiceStartType("        START_TYPE         : 4   DISABLED"),
            "DISABLED must not be treated as automatic.");
        Require(!AgentProtocol.IsAutomaticServiceStartType(""),
            "Empty sc qc output must not be treated as automatic.");

        Require(AgentProtocol.ShouldStartMinimized(new[] { "--minimized" }),
            "--minimized must start minimized to tray.");
        Require(AgentProtocol.ShouldStartMinimized(new[] { "--TRAY" }),
            "--tray must start minimized to tray (case-insensitive).");
        Require(!AgentProtocol.ShouldStartMinimized(new string[0]),
            "No arguments must open the window normally.");
        Require(!AgentProtocol.ShouldStartMinimized(new[] { "--service" }),
            "--service must not be treated as start-minimized.");
    }

    private static int Main()
    {
        try
        {
            RunAsync().GetAwaiter().GetResult();
            Console.WriteLine("Agent protocol tests passed.");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine(ex);
            return 1;
        }
    }
}
