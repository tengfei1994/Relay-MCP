using RelayAgent.Shared;
using System;
using System.Net.Http;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Media;

namespace RelayAgent.Client
{
    public partial class MainWindow
    {
        private CancellationTokenSource _pairing;

        private void OpenConnection_Click(object sender, RoutedEventArgs e)
        {
            ShowPage("ConnectionPage");
            PairUrl.Focus();
        }

        private void PairCancel_Click(object sender, RoutedEventArgs e)
        {
            _pairing?.Cancel();
        }

        private void PairCopy_Click(object sender, RoutedEventArgs e)
        {
            if (string.IsNullOrEmpty(PairCode.Text)) return;
            try
            {
                Clipboard.SetText(PairCode.Text);
                SetFooter("Pairing code copied. Only paste it in your own Relay console.");
            }
            catch (System.Runtime.InteropServices.ExternalException)
            {
                SetFooter("Clipboard unavailable. Enter the pairing code manually.");
            }
        }

        private void DisplayPairingCode(string code)
        {
            PairCode.Text = code;
            PairCodePanel.Visibility = Visibility.Visible;
            ShowPairingMessage("Open Agents & servers → Pair agent in Relay. Enter the code and verify the computer name.", PrimaryBrush);
            PairCancel.BringIntoView();
        }

        private void ShowPairingMessage(string message, Brush color)
        {
            PairStatus.Text = message;
            PairStatus.Foreground = color;
        }

        private async void PairStart_Click(object sender, RoutedEventArgs e)
        {
            if (_pairing != null) return;
            var saved = false;
            try
            {
                if (!new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator))
                    throw new InvalidOperationException("Run Relay Agent as administrator to pair and start the Windows service.");
                var relay = AgentPairingClient.BaseAddress(
                    string.IsNullOrWhiteSpace(PairUrl.Text) ? _loadedConfig.RelayUrl : PairUrl.Text);
                if (relay.Scheme == Uri.UriSchemeHttp && !relay.IsLoopback &&
                    MessageBox.Show(this, "This address uses unencrypted HTTP. Use HTTPS to protect the agent credential. Continue on this trusted network?",
                        "Unencrypted Relay address", MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No) != MessageBoxResult.Yes) return;
                if (!string.IsNullOrEmpty(_loadedConfig.Token) &&
                    MessageBox.Show(this, "Pairing will replace the saved connection on this computer after approval. Continue?",
                        "Replace agent connection", MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No) != MessageBoxResult.Yes) return;

                _pairing = new CancellationTokenSource();
                var cancellation = _pairing.Token;
                PairStart.Visibility = Visibility.Collapsed;
                PairCancel.Visibility = Visibility.Visible;
                PairUrl.IsEnabled = ManualSetup.IsEnabled = false;
                ShowPairingMessage("Requesting a one-time code…", PrimaryBrush);
                using (var device = new AgentPairingClient(relay))
                {
                    AgentPairingClient.Reply approval;
                    try
                    {
                        approval = await device.PairAsync(DisplayPairingCode, cancellation);
                    }
                    catch
                    {
                        await device.CancelAsync();
                        throw;
                    }
                    cancellation.ThrowIfCancellationRequested();
                    PairCancel.Visibility = PairCodePanel.Visibility = Visibility.Collapsed;
                    var config = ReadConfigurationFromView();
                    config.RelayUrl = relay.AbsoluteUri.TrimEnd('/');
                    config.AgentId = approval.agentId;
                    config.Token = approval.token;
                    config.Save();
                    saved = true;
                    _loadedConfig = config;
                    _configurationLoadError = "";
                    PairUrl.Clear();
                    LoadConfigurationIntoView();
                    await WaitForServiceAsync(device, approval, cancellation);
                }
            }
            catch (OperationCanceledException)
            {
                ShowPairingMessage(_pairing?.IsCancellationRequested == true ? "Pairing cancelled." : "Relay timed out. Get a new code.", MutedBrush);
            }
            catch (HttpRequestException)
            {
                ShowPairingMessage("Cannot reach Relay. Check the base URL, network and certificate.", DangerBrush);
            }
            catch (Exception ex)
            {
                ShowPairingMessage((saved ? "Credentials saved. " : "") + ex.Message, DangerBrush);
            }
            finally
            {
                _pairing?.Dispose();
                _pairing = null;
                PairStart.Visibility = Visibility.Visible;
                PairCode.Text = "";
                PairCancel.Visibility = PairCodePanel.Visibility = Visibility.Collapsed;
                PairUrl.IsEnabled = ManualSetup.IsEnabled = true;
            }
        }

        private async Task WaitForServiceAsync(AgentPairingClient device, AgentPairingClient.Reply approval, CancellationToken cancellation)
        {
            ShowPairingMessage("Credentials saved. Waiting for the Windows service to check in…", PrimaryBrush);
            if (QueryService() == "not installed" && !InstallService())
                throw new InvalidOperationException("Installation failed. Retry Install Service in Service Control.");
            // An existing service reloads agent.env on each cycle. Don't interrupt a running job.
            if (QueryService() == "stopped" && RunSc("start " + AgentConfig.ServiceName).ExitCode != 0)
                throw new InvalidOperationException("Start failed. Retry Start in Service Control.");
            RefreshRuntimeStatus();
            var timer = System.Diagnostics.Stopwatch.StartNew();
            while (timer.Elapsed.TotalSeconds < Math.Max(30, _loadedConfig.PollSeconds + 10))
            {
                await Task.Delay(3000, cancellation);
                try
                {
                    // A local timestamp can still belong to the old configuration.
                    if (!await device.HasCheckedInAsync(approval, cancellation)) continue;
                    ShowPairingMessage("Connected. The Windows service checked in with Relay.", SuccessBrush);
                    RefreshRuntimeStatus();
                    return;
                }
                catch (HttpRequestException) { }
                catch (TaskCanceledException) when (!cancellation.IsCancellationRequested) { }
            }
            ShowPairingMessage("Credentials saved. Still waiting for a heartbeat. Check Service Control and the agent log.", WarningBrush);
        }
    }
}
