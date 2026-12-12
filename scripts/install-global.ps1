[CmdletBinding()]
param(
    [string]$Target = "",
    [switch]$SkipBuild,
    [switch]$Refresh
)

$ErrorActionPreference = 'Stop'
Push-Location -LiteralPath (Join-Path $PSScriptRoot '..')
try {
    $deployArguments = @('scripts/setup.mjs')
    if ($SkipBuild) {
        $deployArguments += '--skip-build'
    }
    if ($Target -ne '') {
        $deployArguments += "--target=$Target"
    }
    & node @deployArguments
    if ($LASTEXITCODE -ne 0) {
        throw "AI Image Studio deployment failed (exit code $LASTEXITCODE)."
    }

    if ($Refresh) {
        if ([string]::IsNullOrWhiteSpace($env:ANTIGRAVITY_CSRF_TOKEN)) {
            Write-Warning 'MCP refresh skipped because ANTIGRAVITY_CSRF_TOKEN is unset.'
        } else {
            $address = $env:ANTIGRAVITY_LS_ADDRESS
            if ([string]::IsNullOrWhiteSpace($address)) {
                $address = 'localhost:5387'
            }
            $request = @{
                Uri = "http://$address/exa.language_server_pb.LanguageServerService/RefreshMcpServers"
                Method = 'Post'
                ContentType = 'application/json'
                Headers = @{
                    'x-codeium-csrf-token' = $env:ANTIGRAVITY_CSRF_TOKEN
                    'Connect-Protocol-Version' = '1'
                }
                Body = '{"serverName":"ai-image-studio_studio"}'
                TimeoutSec = 15
                MaximumRedirection = 0
                UseBasicParsing = $true
            }
            try {
                $response = Invoke-WebRequest @request
                Write-Output "Refreshed ai-image-studio_studio (HTTP $($response.StatusCode))."
            } catch {
                throw "Antigravity MCP refresh failed: $($_.Exception.Message)"
            }
        }
    }
} finally {
    Pop-Location
}
