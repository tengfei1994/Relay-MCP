using System.Reflection;
using System.Runtime.InteropServices;

[assembly: AssemblyTitle("Relay MCP Agent Client")]
[assembly: AssemblyDescription("Outbound Relay MCP Agent, service manager, database access helper, and command audit client.")]
[assembly: AssemblyCompany("Relay MCP")]
[assembly: AssemblyProduct("Relay MCP Agent Client")]
[assembly: AssemblyCopyright("Copyright 2026")]
[assembly: ComVisible(false)]
[assembly: AssemblyVersion(RelayAgent.Client.AgentVersion.Number + ".0")]
[assembly: AssemblyFileVersion(RelayAgent.Client.AgentVersion.Number + ".0")]
[assembly: AssemblyInformationalVersion(RelayAgent.Client.AgentVersion.Number)]

namespace RelayAgent.Client
{
    internal static class AgentVersion
    {
        public const string Number = "1.1.1";
    }
}
