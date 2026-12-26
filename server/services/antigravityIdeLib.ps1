# Win32 & UI Automation helpers for Antigravity IDE Control
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ProgressPreference = 'SilentlyContinue'

Add-Type -AssemblyName System.Windows.Forms

function Throw-IdeJsonError {
  param([string]$Code, [string]$Message)
  $obj = [pscustomobject]@{ error = $Code; message = $Message } | ConvertTo-Json -Compress
  throw ('__RI_JSON_ERROR__' + $obj)
}

function Assert-IdeWindow {
  param([long]$Hwnd)
  if ($Hwnd -le 0 -or -not [RWin]::IsWindowOnDefault($Hwnd)) {
    Throw-IdeJsonError -Code 'window_not_found' -Message ("Antigravity IDE window $Hwnd is no longer open. Refresh the IDE list.")
  }
  $all = @([RWin]::ListWindows())
  $win = $all | Where-Object { [long]$_.Handle -eq $Hwnd } | Select-Object -First 1
  if ($null -eq $win) {
    Throw-IdeJsonError -Code 'window_not_found' -Message ("Antigravity IDE window $Hwnd is no longer visible. Refresh the IDE list.")
  }
  if ($win.Process -notmatch 'Antigravity IDE' -and $win.Title -notmatch 'Antigravity IDE') {
    Throw-IdeJsonError -Code 'not_ide_window' -Message ("Window $Hwnd is not an Antigravity IDE window.")
  }
  return $win
}

function Try-FocusIdeWindow {
  param([long]$Hwnd)
  $win = Assert-IdeWindow -Hwnd $Hwnd
  $h = [IntPtr]$Hwnd
  try {
    if ([RWin]::ForceForeground($h)) {
      Start-Sleep -Milliseconds 100
    }
    $fg = [RWin]::Foreground()
    if ($fg -eq $Hwnd) { return $true }
    $fgTitle = [RWin]::ForegroundTitle()
    if ($fgTitle -and $win.Title -and $fgTitle -ieq $win.Title) { return $true }
  } catch {}
  return $false
}

function Focus-IdeWindow {
  param([long]$Hwnd)
  $win = Assert-IdeWindow -Hwnd $Hwnd
  $h = [IntPtr]$Hwnd
  for ($i = 0; $i -lt 5; $i++) {
    if ([RWin]::ForceForeground($h)) {
      Start-Sleep -Milliseconds 120
      if ([RWin]::Foreground() -eq $Hwnd) { break }
    }
    Start-Sleep -Milliseconds 150
  }
  $fg = [RWin]::Foreground()
  if ($fg -ne $Hwnd) {
    $fgTitle = [RWin]::ForegroundTitle()
    if ($fg -eq 0) {
      Throw-IdeJsonError -Code 'desktop_locked' -Message 'Cannot focus Antigravity IDE because the Windows desktop appears locked or no window has focus. Unlock Windows (or keep the RDP window active) and try again.'
    }
    if (-not ($fgTitle -and $win.Title -and $fgTitle -ieq $win.Title)) {
      Throw-IdeJsonError -Code 'focus_failed' -Message ('Could not bring "' + $win.Title + '" to the foreground (current foreground: "' + $fgTitle + '").')
    }
  }
  return $win
}

function Get-AgentRootDoc {
  param([System.Windows.Automation.AutomationElement]$WinRoot)
  if ($null -eq $WinRoot) { return $null }
  $condDoc = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Document
  )
  $docs = $WinRoot.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condDoc)
  $agentFrame = $null
  foreach ($d in $docs) {
    try {
      if ($d.Current.AutomationId -eq 'active-frame' -or $d.Current.Name -eq 'Agent') {
        $agentFrame = $d
        break
      }
    } catch {}
  }
  if ($null -eq $agentFrame) { return $null }
  $innerDocs = $agentFrame.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condDoc)
  $best = $agentFrame
  foreach ($d in $innerDocs) {
    try {
      if ($d.Current.AutomationId -eq 'RootWebArea') {
        $best = $d
      }
    } catch {}
  }
  return $best
}

function Click-AtPoint {
  param([int]$X, [int]$Y)
  [RWin]::SetCursorPos($X, $Y) | Out-Null
  Start-Sleep -Milliseconds 35
  [RWin]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)
  Start-Sleep -Milliseconds 35
  [RWin]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)
}

function Invoke-UiaElement {
  param(
    [System.Windows.Automation.AutomationElement]$El,
    [switch]$NoMouseFallback
  )
  if ($null -eq $El) { return $false }
  try {
    $pat = $null
    if ($El.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) {
      $pat.Invoke()
      return $true
    }
  } catch {}
  try {
    $tpat = $null
    if ($El.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tpat)) {
      $tpat.Toggle()
      return $true
    }
  } catch {}
  try {
    $spat = $null
    if ($El.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$spat)) {
      $spat.Select()
      return $true
    }
  } catch {}
  if (-not $NoMouseFallback -and [RWin]::Foreground() -ne 0) {
    try {
      $r = $El.Current.BoundingRectangle
      if (-not $r.IsEmpty -and $r.Width -gt 0 -and $r.Height -gt 0) {
        $cx = [int]($r.X + ($r.Width / 2))
        $cy = [int]($r.Y + ($r.Height / 2))
        Click-AtPoint -X $cx -Y $cy
        return $true
      }
    } catch {}
  }
  return $false
}

function Try-SetUiaValue {
  param([System.Windows.Automation.AutomationElement]$El, [string]$Text)
  if ($null -eq $El) { return $false }
  try {
    $vpat = $null
    if ($El.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vpat)) {
      if (-not $vpat.Current.IsReadOnly) {
        $vpat.SetValue($Text)
        Start-Sleep -Milliseconds 80
        $after = [string]$vpat.Current.Value
        if ($Text.Length -eq 0 -or ($after -and $after.Contains($Text.Substring(0, [Math]::Min($Text.Length, 16))))) {
          return $true
        }
      }
    }
  } catch {}
  return $false
}

function Click-UiaElementCenter {
  param([System.Windows.Automation.AutomationElement]$El)
  if ($null -eq $El) { return $false }
  try {
    $r = $El.Current.BoundingRectangle
    if (-not $r.IsEmpty -and $r.Width -gt 0 -and $r.Height -gt 0) {
      $cx = [int]($r.X + ($r.Width / 2))
      $cy = [int]($r.Y + ($r.Height / 2))
      Click-AtPoint -X $cx -Y $cy
      return $true
    }
  } catch {}
  return (Invoke-UiaElement $El)
}

function Ensure-AgentOpen {
  param([long]$Hwnd)
  $winRoot = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
  $agentDoc = Get-AgentRootDoc -WinRoot $winRoot
  if ($null -ne $agentDoc) { return $agentDoc }

  $condChk = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::CheckBox
  )
  $checks = $winRoot.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condChk)
  $toggleBtn = $null
  foreach ($c in $checks) {
    try {
      if ($c.Current.Name -like 'Toggle Agent*') { $toggleBtn = $c; break }
    } catch {}
  }
  if ($null -ne $toggleBtn) {
    Invoke-UiaElement $toggleBtn | Out-Null
  } elseif ([RWin]::Foreground() -ne 0) {
    [System.Windows.Forms.SendKeys]::SendWait('^%b')
  }

  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 200
    $winRoot = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
    $agentDoc = Get-AgentRootDoc -WinRoot $winRoot
    if ($null -ne $agentDoc) { return $agentDoc }
  }
  Throw-IdeJsonError -Code 'agent_panel_unavailable' -Message 'Antigravity Agent panel could not be opened in this IDE window.'
}

function Read-ChangedFiles {
  param([System.Windows.Automation.AutomationElement]$AgentDoc)
  $files = [System.Collections.ArrayList]::new()
  if ($null -eq $AgentDoc) { return @() }
  $all = $AgentDoc.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)

  $fcIdx = -1
  for ($i = $all.Count - 1; $i -ge 0; $i--) {
    try {
      if ($all[$i].Current.ControlType.ProgrammaticName -eq 'ControlType.Button' -and [string]$all[$i].Current.Name -match '^\d+\s+Files?\s+With\s+Changes$') {
        $fcIdx = $i
        break
      }
    } catch {}
  }
  if ($fcIdx -le 0) { return @() }

  # Walk backward from the "N Files With Changes" button up to the previous Response actions / Conversation Log boundary
  $startIdx = 0
  for ($j = $fcIdx - 1; $j -ge 0; $j--) {
    try {
      $ct = $all[$j].Current.ControlType.ProgrammaticName
      $nm = [string]$all[$j].Current.Name
      if (($ct -eq 'ControlType.Group' -and $nm -eq 'Response actions') -or
          ($ct -eq 'ControlType.Button' -and $nm -in @('Bad response','Good response','Fork Conversation','Undo to this point')) -or
          ($ct -eq 'ControlType.Text' -and $nm -eq 'Conversation Log')) {
        $startIdx = $j + 1
        break
      }
    } catch {}
  }

  # Collect text nodes in that slice; each changed file entry has:
  #   Text '+' , Text '<added>' , Text '-' , Text '<removed>' , Text '<fileName>' , [optional Text '<fullPath>']
  $texts = [System.Collections.ArrayList]::new()
  for ($k = $startIdx; $k -lt $fcIdx; $k++) {
    try {
      $n = $all[$k]
      if ($n.Current.ControlType.ProgrammaticName -eq 'ControlType.Text') {
        $nm = [string]$n.Current.Name
        if ($nm -ne '') {
          $r = $n.Current.BoundingRectangle
          $y = if ($r.IsEmpty) { -1 } else { [int]$r.Y }
          [void]$texts.Add([pscustomobject]@{ text = $nm; y = $y })
        }
      }
    } catch {}
  }

  $arr = $texts.ToArray()
  $seen = @{}
  $idx = 0
  while ($idx -lt $arr.Length) {
    # Match pattern: '+' <digits> '-' <digits> <name> [optional <path> on same row]
    if ($idx + 4 -lt $arr.Length -and
        $arr[$idx].text -eq '+' -and
        $arr[$idx + 1].text -match '^\d+$' -and
        $arr[$idx + 2].text -eq '-' -and
        $arr[$idx + 3].text -match '^\d+$') {
      $added = [int]$arr[$idx + 1].text
      $removed = [int]$arr[$idx + 3].text
      $name = $arr[$idx + 4].text.Trim()
      $rowY = $arr[$idx].y
      $fullPath = ''
      $step = 5
      if ($idx + 5 -lt $arr.Length -and $arr[$idx + 5].text -ne '+') {
        $cand = $arr[$idx + 5].text.Trim()
        $sameRow = ($rowY -lt 0 -or $arr[$idx + 5].y -lt 0 -or [Math]::Abs($arr[$idx + 5].y - $rowY) -le 14)
        if ($sameRow -and ($cand -match '[/\\:]' -or $cand.EndsWith($name))) {
          $fullPath = $cand
          $step = 6
        }
      }
      $rawKey = if ($fullPath) { $fullPath } else { $name }
      $key = $rawKey.ToLowerInvariant()
      if ($name -and -not $seen.ContainsKey($key)) {
        $seen[$key] = $true
        [void]$files.Add([pscustomobject]@{
          name = $name
          path = $fullPath
          added = $added
          removed = $removed
        })
      }
      $idx += $step
      continue
    }
    $idx++
  }

  return @($files.ToArray())
}

function Read-AgentSnapshot {
  param([long]$Hwnd, [switch]$IncludeMessages)
  $winRoot = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
  $agentDoc = Get-AgentRootDoc -WinRoot $winRoot
  if ($null -eq $agentDoc) {
    return [pscustomobject]@{
      agentOpen = $false
      activeConversation = $null
      running = $false
      canSend = $false
      model = $null
      permissionPreset = $null
      filesChanged = $null
      messages = @()
    }
  }

  $activeConv = $null
  $running = $false
  $canSend = $false
  $model = $null
  $perm = $null
  $filesChanged = $null

  try {
    $docName = [string]$agentDoc.Current.Name
    if ($docName -and $docName -match '^(.+?)\s+-\s+.+?\s+-\s+Antigravity$') {
      $activeConv = $Matches[1].Trim()
    }
  } catch {}

  $condBtn = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Button
  )
  $btns = $agentDoc.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condBtn)
  foreach ($b in $btns) {
    try {
      $nm = [string]$b.Current.Name
      $cls = [string]$b.Current.ClassName
      if ($nm -like 'Conversation: *') {
        $activeConv = $nm.Substring(14).Trim()
      } elseif ($nm -like 'Cancel*' -or $cls -like '*agy-stop-button*') {
        $running = $true
      } elseif ($nm -eq 'Send message' -or $cls -like '*agy-send-button*') {
        $canSend = $true
      } elseif ($nm -like 'Select model, current: *') {
        $rawModel = $nm.Substring(23)
        $dotIdx = $rawModel.IndexOf('.')
        $model = if ($dotIdx -gt 0) { $rawModel.Substring(0, $dotIdx).Trim() } else { $rawModel.Trim() }
      } elseif ($nm -like 'Agent permissions preset*') {
        if ($nm -match 'current:\s*([^,\.]+)') { $perm = $Matches[1].Trim() }
        elseif ($nm -match 'preset:\s*([^,\.]+)') { $perm = $Matches[1].Trim() }
      } elseif ($nm -match '^\d+\s+Files?\s+With\s+Changes$') {
        $filesChanged = $nm
      }
    } catch {}
  }

  $messages = @()
  if ($IncludeMessages) {
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $condLog = New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::NameProperty,
      'Conversation Log'
    )
    $logEl = $agentDoc.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $condLog)
    $container = if ($null -ne $logEl) { $walker.GetParent($logEl) } else { $null }

    function Format-InlineText {
      param([System.Windows.Automation.AutomationElement]$Node)
      $ct = $Node.Current.ControlType.ProgrammaticName
      $nm = [string]$Node.Current.Name
      if ($ct -eq 'ControlType.Button') {
        $cls = [string]$Node.Current.ClassName
        if ($cls -like '*inline-flex*' -and $nm -and $nm -notmatch '^(Copy|Undo to this point|Expand table|Table options)$') {
          return ('`' + $nm + '`')
        }
        return ''
      }
      if ($ct -eq 'ControlType.Text') {
        if (-not $nm) { return '' }
        $r = $Node.Current.BoundingRectangle
        $isInlineCode = (-not $r.IsEmpty -and $r.Height -gt 0 -and $r.Height -le 24 -and $nm.Length -le 90 -and $nm -notmatch '^\s|\s$' -and $nm -notmatch '^[.,;:!?)]+$')
        if ($isInlineCode) { return ('`' + $nm + '`') }
        return $nm
      }
      if ($ct -eq 'ControlType.Hyperlink' -and $nm) { return $nm }
      return ''
    }

    function Format-ListMarkdown {
      param([System.Windows.Automation.AutomationElement]$ListEl, [int]$Depth = 0)
      $lines = [System.Collections.ArrayList]::new()
      $indent = '  ' * $Depth
      $child = $walker.GetFirstChild($ListEl)
      $guard = 0
      while ($null -ne $child -and $guard -lt 100) {
        $guard++
        try {
          $cct = $child.Current.ControlType.ProgrammaticName
          if ($cct -eq 'ControlType.ListItem') {
            $itemName = ([string]$child.Current.Name).Trim()
            # Check if this ListItem has nested sub-lists
            $subLists = [System.Collections.ArrayList]::new()
            $gc = $walker.GetFirstChild($child)
            $gcGuard = 0
            while ($null -ne $gc -and $gcGuard -lt 60) {
              $gcGuard++
              try {
                if ($gc.Current.ControlType.ProgrammaticName -eq 'ControlType.List') {
                  [void]$subLists.Add($gc)
                }
              } catch {}
              $gc = $walker.GetNextSibling($gc)
            }
            if ($itemName) {
              # If sub-lists exist, trim duplicated sub-list text if concatenated at end
              if ($subLists.Count -gt 0) {
                $ownParts = [System.Collections.ArrayList]::new()
                $gc2 = $walker.GetFirstChild($child)
                $g2 = 0
                while ($null -ne $gc2 -and $g2 -lt 60) {
                  $g2++
                  try {
                    $gct = $gc2.Current.ControlType.ProgrammaticName
                    if ($gct -eq 'ControlType.List') { break }
                    $tok = Format-InlineText -Node $gc2
                    if ($tok) { [void]$ownParts.Add($tok) }
                  } catch {}
                  $gc2 = $walker.GetNextSibling($gc2)
                }
                $ownLine = (($ownParts.ToArray()) -join '').Trim()
                if ($ownLine) { [void]$lines.Add("$indent- $ownLine") }
                else { [void]$lines.Add("$indent- $itemName") }
                foreach ($sl in $subLists) {
                  $subMd = Format-ListMarkdown -ListEl $sl -Depth ($Depth + 1)
                  if ($subMd) { [void]$lines.Add($subMd) }
                }
              } else {
                [void]$lines.Add("$indent- $itemName")
              }
            }
          } elseif ($cct -eq 'ControlType.List') {
            $subMd = Format-ListMarkdown -ListEl $child -Depth ($Depth + 1)
            if ($subMd) { [void]$lines.Add($subMd) }
          }
        } catch {}
        $child = $walker.GetNextSibling($child)
      }
      return ($lines.ToArray() -join "`n")
    }

    function Format-TableMarkdown {
      param([System.Windows.Automation.AutomationElement]$TableEl)
      $rows = [System.Collections.ArrayList]::new()
      $rowEl = $walker.GetFirstChild($TableEl)
      $rGuard = 0
      while ($null -ne $rowEl -and $rGuard -lt 60) {
        $rGuard++
        try {
          $rct = $rowEl.Current.ControlType.ProgrammaticName
          $rlct = [string]$rowEl.Current.LocalizedControlType
          if ($rct -eq 'ControlType.DataItem' -and $rlct -eq 'row') {
            $cells = [System.Collections.ArrayList]::new()
            $cellEl = $walker.GetFirstChild($rowEl)
            $cGuard = 0
            while ($null -ne $cellEl -and $cGuard -lt 20) {
              $cGuard++
              try {
                $val = (([string]$cellEl.Current.Name) -replace "\r?\n", ' ' -replace '\|', '\|').Trim()
                [void]$cells.Add($val)
              } catch {}
              $cellEl = $walker.GetNextSibling($cellEl)
            }
            if ($cells.Count -gt 0) { [void]$rows.Add($cells.ToArray()) }
          }
        } catch {}
        $rowEl = $walker.GetNextSibling($rowEl)
      }
      if ($rows.Count -eq 0) { return '' }
      $colCount = $rows[0].Length
      $mdLines = [System.Collections.ArrayList]::new()
      [void]$mdLines.Add('| ' + ($rows[0] -join ' | ') + ' |')
      $sep = @()
      for ($k = 0; $k -lt $colCount; $k++) { $sep += '---' }
      [void]$mdLines.Add('| ' + ($sep -join ' | ') + ' |')
      for ($ri = 1; $ri -lt $rows.Count; $ri++) {
        $rCells = @($rows[$ri])
        while ($rCells.Length -lt $colCount) { $rCells += '' }
        [void]$mdLines.Add('| ' + ($rCells[0..($colCount - 1)] -join ' | ') + ' |')
      }
      return ($mdLines.ToArray() -join "`n")
    }

    function Collect-GroupText {
      param([System.Windows.Automation.AutomationElement]$GrpEl)
      $desc = $GrpEl.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
      $buf = [System.Collections.ArrayList]::new()
      $prevBottom = $null
      $lim = [Math]::Min($desc.Count, 300)
      for ($k = 0; $k -lt $lim; $k++) {
        try {
          $dn = $desc[$k]
          $dct = $dn.Current.ControlType.ProgrammaticName
          if ($dct -eq 'ControlType.Text') {
            $t = [string]$dn.Current.Name
            if (-not $t -or $t -match '^(Copy|Undo to this point|\d+[smhd]\s+ago|just now)$') { continue }
            $dr = $dn.Current.BoundingRectangle
            if ($null -ne $prevBottom -and -not $dr.IsEmpty -and $dr.Y -gt ($prevBottom + 10)) {
              [void]$buf.Add("`n")
            }
            [void]$buf.Add($t)
            if (-not $dr.IsEmpty) { $prevBottom = $dr.Y + $dr.Height }
          }
        } catch {}
      }
      return (($buf.ToArray()) -join '').Trim()
    }

    if ($null -ne $container) {
      $turns = [System.Collections.ArrayList]::new()
      $curRole = $null
      $blocks = [System.Collections.ArrayList]::new()
      $inlineBuf = [System.Collections.ArrayList]::new()
      $lastInlineBottom = $null

      $flushInline = {
        if ($inlineBuf.Count -gt 0) {
          $para = (($inlineBuf.ToArray()) -join '').Trim()
          # Merge adjacent inline-code spans that Chromium split across wrapped lines (`foo``bar` -> `foobar`)
          $para = $para -replace '``', ''
          if ($para.Length -gt 0) { [void]$blocks.Add($para) }
          $inlineBuf.Clear()
        }
        $lastInlineBottom = $null
      }

      $flushTurn = {
        . $flushInline
        if ($null -ne $curRole -and $blocks.Count -gt 0) {
          $joined = (($blocks.ToArray()) -join "`n`n").Trim()
          if ($joined.Length -gt 0) {
            if ($joined.Length -gt 12000) { $joined = $joined.Substring(0, 12000) + "`n..." }
            [void]$turns.Add([pscustomobject]@{ role = $curRole; text = $joined })
          }
        }
        $blocks.Clear()
      }

      $node = $walker.GetFirstChild($container)
      $nodeGuard = 0
      while ($null -ne $node -and $nodeGuard -lt 1500) {
        $nodeGuard++
        try {
          $ct = $node.Current.ControlType.ProgrammaticName
          $lct = [string]$node.Current.LocalizedControlType
          $cls = [string]$node.Current.ClassName
          $nm = [string]$node.Current.Name
          $rect = $node.Current.BoundingRectangle

          if ($ct -eq 'ControlType.ComboBox' -and $nm -eq 'Message input') { break }

          # Turn boundaries (sr-only headings)
          if ($ct -eq 'ControlType.Text' -and $cls -like '*sr-only*') {
            if ($nm -eq 'You said') {
              . $flushTurn
              $curRole = 'user'
            } elseif ($nm -eq 'Agent said' -or $nm -eq 'Agent working') {
              . $flushTurn
              $curRole = 'assistant'
            }
            $node = $walker.GetNextSibling($node)
            continue
          }

          if ($null -eq $curRole) {
            $node = $walker.GetNextSibling($node)
            continue
          }

          # Non-sr-only Markdown Heading
          if ($ct -eq 'ControlType.Text' -and $lct -eq 'heading') {
            . $flushInline
            if ($nm.Trim()) { [void]$blocks.Add('### ' + $nm.Trim()) }
            $node = $walker.GetNextSibling($node)
            continue
          }

          # List (bullets / steps)
          if ($ct -eq 'ControlType.List') {
            . $flushInline
            $listMd = Format-ListMarkdown -ListEl $node -Depth 0
            if ($listMd) { [void]$blocks.Add($listMd) }
            $node = $walker.GetNextSibling($node)
            continue
          }

          # Table
          if ($ct -eq 'ControlType.Table') {
            . $flushInline
            $tblMd = Format-TableMarkdown -TableEl $node
            if ($tblMd) { [void]$blocks.Add($tblMd) }
            $node = $walker.GetNextSibling($node)
            continue
          }

          # Group (blockquote, collapsed user message, code block, or UI chrome)
          if ($ct -eq 'ControlType.Group') {
            if ($nm -eq 'Response actions') {
              $node = $walker.GetNextSibling($node)
              continue
            }
            if ($lct -eq 'blockquote') {
              . $flushInline
              $qt = Collect-GroupText -GrpEl $node
              if ($qt) {
                $qLines = ($qt -split "\r?\n") | ForEach-Object { "> $_" }
                [void]$blocks.Add(($qLines -join "`n"))
              }
            } elseif ($nm -eq 'Expand message') {
              . $flushInline
              $ut = Collect-GroupText -GrpEl $node
              if ($ut) { [void]$blocks.Add($ut) }
            } elseif ($cls -match 'code|pre|shiki|hljs|font-mono') {
              . $flushInline
              $codeTxt = Collect-GroupText -GrpEl $node
              if ($codeTxt) { [void]$blocks.Add(('```' + "`n" + $codeTxt + "`n" + '```')) }
            }
            $node = $walker.GetNextSibling($node)
            continue
          }

          # Buttons inside the log
          if ($ct -eq 'ControlType.Button') {
            if ($cls -like '*inline-flex*' -and $nm -and $nm -notmatch '^(Copy|Undo to this point|Expand table|Table options|Load older messages|No more older messages)') {
              # Inline file / artifact chip inside prose
              if ($null -ne $lastInlineBottom -and -not $rect.IsEmpty -and $rect.Y -gt ($lastInlineBottom + 14)) {
                . $flushInline
              }
              [void]$inlineBuf.Add('`' + $nm + '`')
              if (-not $rect.IsEmpty) {
                $bVal = $rect.Y + $rect.Height
                if ($null -eq $lastInlineBottom -or $bVal -gt $lastInlineBottom) { $lastInlineBottom = $bVal }
              }
            } elseif ($nm -like 'Worked for*') {
              # Separate sequential assistant status blocks cleanly
              . $flushInline
            }
            $node = $walker.GetNextSibling($node)
            continue
          }

          # Regular inline text / code span
          if ($ct -eq 'ControlType.Text') {
            if (-not $nm -or $nm -match '^(Copy|Undo to this point|Ask anything, @ to mention|\d+[smhd]\s+ago|just now)$') {
              $node = $walker.GetNextSibling($node)
              continue
            }
            if ($null -ne $lastInlineBottom -and -not $rect.IsEmpty -and $rect.Y -gt ($lastInlineBottom + 14)) {
              . $flushInline
            }
            $tok = if ($curRole -eq 'assistant') { Format-InlineText -Node $node } else { $nm }
            if ($tok) { [void]$inlineBuf.Add($tok) }
            if (-not $rect.IsEmpty) {
              $bottom = $rect.Y + $rect.Height
              if ($null -eq $lastInlineBottom -or $bottom -gt $lastInlineBottom) { $lastInlineBottom = $bottom }
            }
          }
        } catch {}
        $node = $walker.GetNextSibling($node)
      }
      . $flushTurn

      $turnsArr = $turns.ToArray()
      if ($turnsArr.Length -gt 16) {
        $messages = @($turnsArr[($turnsArr.Length - 16)..($turnsArr.Length - 1)])
      } else {
        $messages = @($turnsArr)
      }
    }
  }

  $changedFiles = @()
  if ($filesChanged) {
    try { $changedFiles = @(Read-ChangedFiles -AgentDoc $agentDoc) } catch { $changedFiles = @() }
  }

  return [pscustomobject]@{
    agentOpen = $true
    activeConversation = $activeConv
    running = $running
    canSend = $canSend
    model = $model
    permissionPreset = $perm
    filesChanged = $filesChanged
    changedFiles = $changedFiles
    messages = $messages
  }
}

function Find-AgentButton {
  param([System.Windows.Automation.AutomationElement]$AgentDoc, [string]$ExactName, [string]$LikeName, [string]$ClassLike)
  $condBtn = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Button
  )
  $btns = $AgentDoc.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condBtn)
  foreach ($b in $btns) {
    try {
      $nm = [string]$b.Current.Name
      $cls = [string]$b.Current.ClassName
      if ($ExactName -and $nm -eq $ExactName) { return $b }
      if ($LikeName -and $nm -like $LikeName) { return $b }
      if ($ClassLike -and $cls -like $ClassLike) { return $b }
    } catch {}
  }
  return $null
}

function Collect-ConversationItems {
  param([System.Windows.Automation.AutomationElement]$AgentDoc, [string]$ActiveTitle)
  $items = [System.Collections.ArrayList]::new()
  $seen = @{}

  $docRect = $AgentDoc.Current.BoundingRectangle
  $all = $AgentDoc.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)

  $ignoreExact = @(
    'New Conversation','More actions','Toggle Sidebar','Search Conversations','Toggle Side Panel',
    'Add Context','Record voice memo','Send message','Copy','Undo to this point','Fork Conversation',
    'Accept all','Reject all','Close','Back','Settings','Antigravity','Conversation Log','You said','Agent said'
  )

  $inLog = $false
  $limit = [Math]::Min($all.Count, 2000)
  for ($i = 0; $i -lt $limit; $i++) {
    $n = $all[$i]
    try {
      $ct = $n.Current.ControlType.ProgrammaticName
      $nm = ([string]$n.Current.Name).Trim()
      if ($ct -eq 'ControlType.Text' -and $nm -eq 'Conversation Log') {
        $inLog = $true
        continue
      }
      if ($ct -eq 'ControlType.ComboBox' -and $nm -eq 'Message input') {
        $inLog = $false
        continue
      }
      if ($inLog) { continue }
      if ($ct -notin @('ControlType.ListItem','ControlType.Button','ControlType.MenuItem','ControlType.TreeItem')) { continue }
      if (-not $nm -or $nm.Length -lt 2 -or $nm.Length -gt 200) { continue }
      if ($ignoreExact -contains $nm) { continue }
      if ($nm -like 'Conversation: *') { continue }
      if ($nm -like 'Select model,*' -or $nm -like 'Agent permissions*' -or $nm -like 'Cancel*' -or $nm -like 'No more older messages*' -or $nm -like 'Worked for*') { continue }
      if ($nm -match '^\d+\s+Files?\s+With\s+Changes$') { continue }
      $r = $n.Current.BoundingRectangle
      if ($r.IsEmpty -or $r.Width -lt 40 -or $r.Height -lt 16 -or $r.Height -gt 90) { continue }
      if (-not $docRect.IsEmpty -and $r.Y -gt ($docRect.Y + $docRect.Height - 90)) { continue }

      $key = $nm.ToLowerInvariant()
      if (-not $seen.ContainsKey($key)) {
        $seen[$key] = $true
        $isActive = ($ActiveTitle -and $nm -ieq $ActiveTitle)
        [void]$items.Add([pscustomobject]@{
          index = $items.Count
          title = $nm
          active = [bool]$isActive
          controlType = ($ct -replace '^ControlType\.', '')
          x = [int]($r.X + ($r.Width / 2))
          y = [int]($r.Y + ($r.Height / 2))
        })
      }
    } catch {}
  }

  if ($ActiveTitle) {
    $actKey = $ActiveTitle.ToLowerInvariant()
    if (-not $seen.ContainsKey($actKey)) {
      $seen[$actKey] = $true
      $items.Insert(0, [pscustomobject]@{
        index = 0
        title = $ActiveTitle
        active = $true
        controlType = 'Active'
        x = 0
        y = 0
      })
      for ($k = 0; $k -lt $items.Count; $k++) { $items[$k].index = $k }
    }
  }

  return @($items.ToArray())
}

function Paste-TextViaClipboard {
  param([string]$Text)
  $hadText = $false
  $prevText = $null
  try {
    if ([System.Windows.Forms.Clipboard]::ContainsText()) {
      $hadText = $true
      $prevText = [System.Windows.Forms.Clipboard]::GetText()
    }
  } catch {}
  try {
    [System.Windows.Forms.Clipboard]::SetText($Text)
    Start-Sleep -Milliseconds 70
    [System.Windows.Forms.SendKeys]::SendWait('^v')
    Start-Sleep -Milliseconds 130
  } finally {
    if ($hadText -and $null -ne $prevText) {
      try {
        Start-Sleep -Milliseconds 80
        [System.Windows.Forms.Clipboard]::SetText($prevText)
      } catch {}
    }
  }
}


function Find-TerminalTextarea {
  param([System.Windows.Automation.AutomationElement]$WinRoot)
  if ($null -eq $WinRoot) { return $null }
  $condEdit = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Edit
  )
  $edits = $WinRoot.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condEdit)
  foreach ($e in $edits) {
    try {
      $cls = [string]$e.Current.ClassName
      $nm = [string]$e.Current.Name
      if ($cls -like '*xterm-helper-textarea*' -or ($nm -like '*Terminal*' -and $cls -notlike '*input*')) {
        return $e
      }
    } catch {}
  }
  return $null
}

function Run-IdeCommandPalette {
  param([string]$CommandName)
  [System.Windows.Forms.SendKeys]::SendWait('^+p')
  Start-Sleep -Milliseconds 320
  Paste-TextViaClipboard -Text $CommandName
  Start-Sleep -Milliseconds 320
  [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
  Start-Sleep -Milliseconds 550
}

function Test-IdeWorkspaceTrustPrompt {
  param([System.Windows.Automation.AutomationElement]$WinRoot)
  if ($null -eq $WinRoot) { return $false }
  $condBtn = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Button
  )
  $btns = $WinRoot.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condBtn)
  foreach ($b in $btns) {
    try {
      if ([string]$b.Current.Name -like 'Yes, I trust the authors*') { return $true }
    } catch {}
  }
  return $false
}

function Ensure-IdeTerminalFocused {
  param([long]$Hwnd, [switch]$CreateNew)
  Focus-IdeWindow -Hwnd $hwnd | Out-Null

  $winRoot = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
  if (Test-IdeWorkspaceTrustPrompt -WinRoot $winRoot) {
    Throw-IdeJsonError -Code 'workspace_untrusted' -Message 'This Antigravity IDE window is waiting for Workspace Trust approval. Click "Yes, I trust the authors" in the IDE window first, then try again.'
  }

  if ($CreateNew) {
    Run-IdeCommandPalette -CommandName 'Terminal: Create New Terminal'
    Start-Sleep -Milliseconds 450
    # In a multi-root workspace, VS Code may show a Quick Pick asking which folder to open the terminal in
    $winRootPick = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
    $condEdit = New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Edit
    )
    $edits = $winRootPick.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condEdit)
    foreach ($e in $edits) {
      try {
        if ([string]$e.Current.Name -like '*current working directory*' -or [string]$e.Current.Name -like '*Select a folder*') {
          [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
          Start-Sleep -Milliseconds 500
          break
        }
      } catch {}
    }
    for ($i = 0; $i -lt 12; $i++) {
      $winRootNew = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
      $taNew = Find-TerminalTextarea -WinRoot $winRootNew
      if ($null -ne $taNew) {
        try { $taNew.SetFocus() } catch {}
        Start-Sleep -Milliseconds 900
        return $true
      }
      Start-Sleep -Milliseconds 250
    }
    return $true
  }

  $ta = Find-TerminalTextarea -WinRoot $winRoot
  if ($null -ne $ta) {
    try { $ta.SetFocus() } catch {}
    Click-UiaElementCenter $ta | Out-Null
    Start-Sleep -Milliseconds 120
    return $true
  }

  # Try switching to Terminal tab directly if panel is open
  $condTab = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::TabItem
  )
  $tabs = $winRoot.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condTab)
  $termTab = $null
  foreach ($t in $tabs) {
    try {
      if ([string]$t.Current.Name -like 'Terminal*') { $termTab = $t; break }
    } catch {}
  }
  if ($null -ne $termTab) {
    Click-UiaElementCenter $termTab | Out-Null
    Start-Sleep -Milliseconds 500
    $winRoot2 = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
    $ta2 = Find-TerminalTextarea -WinRoot $winRoot2
    if ($null -ne $ta2) {
      try { $ta2.SetFocus() } catch {}
      Click-UiaElementCenter $ta2 | Out-Null
      Start-Sleep -Milliseconds 350
      return $true
    }
  }

  # Guaranteed fallback: built-in VS Code command always opens/creates/focuses terminal without toggling it closed
  Run-IdeCommandPalette -CommandName 'Terminal: Focus Terminal'
  for ($i = 0; $i -lt 14; $i++) {
    $winRoot3 = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
    $ta3 = Find-TerminalTextarea -WinRoot $winRoot3
    if ($null -ne $ta3) {
      try { $ta3.SetFocus() } catch {}
      Start-Sleep -Milliseconds 950
      return $true
    }
    Start-Sleep -Milliseconds 250
  }
  Throw-IdeJsonError -Code 'terminal_unavailable' -Message 'Could not open or focus the Integrated Terminal in this Antigravity IDE window.'
}


function Read-HistoryList {
  param([System.Windows.Automation.AutomationElement]$AgentDoc, [string]$ActiveTitle)
  $items = [System.Collections.ArrayList]::new()
  $seen = @{}
  $hasMore = $false
  $moreLabel = $null
  $moreX = 0
  $moreY = 0
  if ($null -eq $AgentDoc) {
    return [pscustomobject]@{ items = @(); hasMore = $false; moreLabel = $null; moreX = 0; moreY = 0 }
  }

  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $condLi = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::ListItem
  )
  $listItems = $AgentDoc.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condLi)

  foreach ($li in $listItems) {
    try {
      $cls = [string]$li.Current.ClassName
      $rawName = ([string]$li.Current.Name).Trim()
      if (-not $rawName) { continue }
      $r = $li.Current.BoundingRectangle

      if ($rawName -match '^Show\s+\d+\s+more') {
        $hasMore = $true
        $moreLabel = $rawName
        if (-not $r.IsEmpty -and $r.Width -gt 0 -and $r.Height -gt 0) {
          $moreX = [int]($r.X + ($r.Width / 2))
          $moreY = [int]($r.Y + ($r.Height / 2))
        }
        continue
      }

      if ($cls -notlike '*cursor-pointer*') { continue }

      # Extract child text tokens to separate Title, Project, and Relative Time cleanly
      $textParts = [System.Collections.ArrayList]::new()
      $descs = $li.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Text
      )))
      foreach ($d in $descs) {
        try {
          $t = ([string]$d.Current.Name).Trim()
          if ($t) { [void]$textParts.Add($t) }
        } catch {}
      }

      $title = $rawName
      $project = ''
      $timeAgo = ''
      $partsArr = $textParts.ToArray()
      if ($partsArr.Length -ge 1) {
        $title = $partsArr[0]
        if ($partsArr.Length -ge 2) {
          $last = $partsArr[$partsArr.Length - 1]
          if ($last -match '^(now|\d+[smhdw]|just now)$') {
            $timeAgo = $last
            if ($partsArr.Length -ge 3) {
              $project = $partsArr[1]
            }
          } else {
            $project = $partsArr[1]
          }
        }
      } else {
        # Fallback regex on rawName: "<Title> <project> [count] <time>"
        if ($rawName -match '^(.+?)\s+([A-Za-z0-9_.\-]+)(?:\s+\d+)?\s+(now|\d+[smhdw])$') {
          $title = $Matches[1].Trim()
          $project = $Matches[2].Trim()
          $timeAgo = $Matches[3].Trim()
        }
      }

      $key = ($title + '|' + $project).ToLowerInvariant()
      if ($title -and -not $seen.ContainsKey($key)) {
        $seen[$key] = $true
        $cx = if (-not $r.IsEmpty -and $r.Width -gt 0) { [int]($r.X + ($r.Width / 2)) } else { 0 }
        $cy = if (-not $r.IsEmpty -and $r.Height -gt 0) { [int]($r.Y + ($r.Height / 2)) } else { 0 }
          $isActive = ($ActiveTitle -and $title -ieq $ActiveTitle)
        [void]$items.Add([pscustomobject]@{
          index = $items.Count
          title = $title
          project = $project
          time = $timeAgo
          rawName = $rawName
          active = [bool]$isActive
          x = $cx
          y = $cy
          el = $li
        })
      }
    } catch {}
  }

  return [pscustomobject]@{
    items = @($items.ToArray())
    hasMore = $hasMore
    moreLabel = $moreLabel
    moreX = $moreX
    moreY = $moreY
  }
}

function Open-SearchConversations {
  param([long]$Hwnd)
  $agentDoc = Ensure-AgentOpen -Hwnd $Hwnd
  $existing = Read-HistoryList -AgentDoc $agentDoc -ActiveTitle ''
  if ($existing.items.Count -gt 0) { return $agentDoc }

  $searchBtn = $null
  for ($attempt = 0; $attempt -lt 20; $attempt++) {
    $winRootNow = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
    $docNow = Get-AgentRootDoc -WinRoot $winRootNow
    if ($null -ne $docNow) {
      $existingNow = Read-HistoryList -AgentDoc $docNow -ActiveTitle ''
      if ($existingNow.items.Count -gt 0) { return $docNow }
      $searchBtn = Find-AgentButton -AgentDoc $docNow -ExactName 'Search Conversations'
      if ($null -eq $searchBtn) {
        $searchBtn = Find-AgentButton -AgentDoc $docNow -LikeName '*Search Conversations*'
      }
      if ($null -ne $searchBtn) { break }
    }
    Start-Sleep -Milliseconds 300
  }
  if ($null -eq $searchBtn) {
    Throw-IdeJsonError -Code 'history_button_not_found' -Message 'Could not find the "Search Conversations" button in the Antigravity Agent panel.'
  }
  Invoke-UiaElement $searchBtn | Out-Null
  for ($i = 0; $i -lt 16; $i++) {
    Start-Sleep -Milliseconds 250
    $winRoot2 = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
    $agentDoc2 = Get-AgentRootDoc -WinRoot $winRoot2
    if ($null -ne $agentDoc2) {
      $check = Read-HistoryList -AgentDoc $agentDoc2 -ActiveTitle ''
      if ($check.items.Count -gt 0) { return $agentDoc2 }
    }
  }
  return (Get-AgentRootDoc -WinRoot ([System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)))
}
