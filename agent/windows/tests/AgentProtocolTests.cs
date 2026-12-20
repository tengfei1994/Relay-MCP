using RelayAgent.Shared;
using System;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading.Tasks;

internal static class AgentProtocolTests
{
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
