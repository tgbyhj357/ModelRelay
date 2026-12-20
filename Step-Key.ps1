param([ValidateSet('Configure','UnlockForClient')][string]$Mode = 'Configure')
$ErrorActionPreference = 'Stop'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1') -ErrorAction Stop
$directory = Join-Path $env:LOCALAPPDATA 'ModelRelay\StepPlatform'
$destination = Join-Path $directory 'cn-key.dpapi'
if ($Mode -eq 'UnlockForClient') {
    if (-not [Console]::IsOutputRedirected) { exit 2 }
    try {
        $sealed = [IO.File]::ReadAllText($destination)
        $secure = ConvertTo-SecureString -String $sealed
        $buffer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($buffer)) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($buffer); $secure.Dispose() }
    } catch { exit 1 }
    exit 0
}

Add-Type -AssemblyName PresentationFramework
$xml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" Title="阶跃 Step 5 · 国内开放平台" Width="470" Height="295" WindowStartupLocation="CenterScreen" ResizeMode="NoResize" Background="#FAFAF9">
  <StackPanel Margin="24,18">
    <TextBlock FontSize="20" FontWeight="SemiBold" Text="配置 Step 5 按量密钥"/>
    <TextBlock Margin="0,10,0,9" TextWrapping="Wrap" Text="请输入国内阶跃开放平台创建的 API Key。它会由当前 Windows 用户加密保存，供本机工作台调用正式模型 step-5。"/>
    <PasswordBox Name="KeyBox" Height="32" Padding="5,3" MaxLength="4096"/>
    <TextBlock Name="Message" Margin="0,5,0,0" Foreground="#A04028" Height="22"/>
    <StackPanel Orientation="Horizontal" HorizontalAlignment="Right" Margin="0,6,0,0">
      <Button Name="Portal" Padding="10,5" Margin="0,0,8,0">打开官方密钥页</Button>
      <Button IsCancel="True" Padding="12,5" Margin="0,0,8,0">取消</Button>
      <Button Name="Save" IsDefault="True" Padding="16,5">保存</Button>
    </StackPanel>
  </StackPanel>
</Window>
'@
$reader = New-Object System.Xml.XmlNodeReader ([xml]$xml)
$window = [Windows.Markup.XamlReader]::Load($reader)
$box = $window.FindName('KeyBox')
$message = $window.FindName('Message')
$window.FindName('Portal').Add_Click({ Start-Process 'https://platform.stepfun.com/interface-key' })
$window.FindName('Save').Add_Click({
    if ($box.Password.Length -lt 12 -or $box.Password -match '\s') {
        $message.Text = '请输入完整密钥，检查首尾空格。'
        return
    }
    $scratch = $null
    $secure = $null
    try {
        [void][IO.Directory]::CreateDirectory($directory)
        $scratch = Join-Path $directory ([guid]::NewGuid().ToString() + '.tmp')
        $secure = $box.SecurePassword
        $encrypted = ConvertFrom-SecureString -SecureString $secure
        [IO.File]::WriteAllText($scratch, $encrypted)
        if ([IO.File]::Exists($destination)) { [IO.File]::Replace($scratch, $destination, [Management.Automation.Language.NullString]::Value) }
        else { [IO.File]::Move($scratch, $destination) }
        [IO.File]::WriteAllText((Join-Path $directory 'cn-api.enabled'),'cn')
        $box.Clear()
        $window.DialogResult = $true
    } catch { $message.Text = '密钥未能保存，请检查本机目录的写入权限。' }
    finally {
        if ($secure) { $secure.Dispose() }
        if ($scratch -and [IO.File]::Exists($scratch)) { [IO.File]::Delete($scratch) }
    }
})
$window.Add_ContentRendered({ [void]$box.Focus(); [void]$window.Activate() })
[void]$window.ShowDialog()
