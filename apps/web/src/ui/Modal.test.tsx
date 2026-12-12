// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { button, cleanup, click, focused, press, queryByRole, render } from '../../test/dom';
import { Menu } from './Menu';
import { Modal } from './Modal';

/** A button opening a settings modal with a field, a menu and a save button. */
function Settings({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  const close = () => {
    onClose?.();
    setOpen(false);
  };
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setOpen(true);
        }}
      >
        Project settings
      </button>
      <button type="button">Behind</button>
      <Modal open={open} onClose={close} title="Project settings">
        <label>
          Name <input defaultValue="cctf-2" />
        </label>
        <Menu
          label="Agent"
          items={[
            { value: 'claude-code', label: 'Claude Code' },
            { value: 'codex', label: 'Codex' },
          ]}
          value="codex"
          onSelect={() => undefined}
          renderTrigger={(props) => (
            <button type="button" {...props}>
              Agent
            </button>
          )}
        />
        <button type="button" onClick={close}>
          Save changes
        </button>
      </Modal>
    </>
  );
}

/** Opens the modal from the keyboard (focus on the opener first) and returns the dialog. */
function open(): HTMLElement {
  button('Project settings').focus();
  click(button('Project settings'));
  const dialog = queryByRole('dialog');
  if (dialog === null) throw new Error('The modal did not open');
  return dialog;
}

afterEach(cleanup);

describe('Modal', () => {
  it('is a modal dialog named by its title, with focus inside', () => {
    render(<Settings />);
    const dialog = open();
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    const title = document.getElementById(dialog.getAttribute('aria-labelledby')!);
    expect(title?.textContent).toBe('Project settings');
    expect(focused()).toBe(button('Close'));
    expect(document.body.style.overflow).toBe('hidden');
  });

  it('keeps Tab and Shift+Tab inside the dialog', () => {
    render(<Settings />);
    const dialog = open();
    const close = button('Close');
    const save = button('Save changes');

    save.focus();
    expect(press(save, 'Tab').defaultPrevented).toBe(true);
    expect(focused()).toBe(close);

    expect(press(close, 'Tab', { shiftKey: true }).defaultPrevented).toBe(true);
    expect(focused()).toBe(save);

    // In the middle, Tab is left to the browser.
    const input = dialog.querySelector('input')!;
    input.focus();
    expect(press(input, 'Tab').defaultPrevented).toBe(false);
  });

  it('pulls focus back in when it lands on the page behind', () => {
    render(<Settings />);
    open();
    button('Behind').focus();
    expect(focused()).toBe(button('Close'));
  });

  it('lets a menu opened from the dialog keep focus', () => {
    render(<Settings />);
    open();
    click(button('Agent'));
    expect(queryByRole('menu')).not.toBeNull();
    expect(focused()?.getAttribute('role')).toBe('menuitemradio');
  });

  it('closes the menu first, then the dialog, on Escape', () => {
    const onClose = vi.fn();
    render(<Settings onClose={onClose} />);
    open();
    click(button('Agent'));
    press(focused()!, 'Escape');
    expect(queryByRole('menu')).toBeNull();
    expect(queryByRole('dialog')).not.toBeNull();
    expect(focused()).toBe(button('Agent'));
    expect(onClose).not.toHaveBeenCalled();

    press(focused()!, 'Escape');
    expect(onClose).toHaveBeenCalledOnce();
    expect(queryByRole('dialog')).toBeNull();
  });

  it('gives focus back to the opener and restores scrolling on close', () => {
    render(<Settings />);
    open();
    press(focused()!, 'Escape');
    expect(focused()).toBe(button('Project settings'));
    expect(document.body.style.overflow).toBe('');
  });

  it('closes from the close button and from a click on the veil', () => {
    const onClose = vi.fn();
    render(<Settings onClose={onClose} />);
    open();
    click(button('Close'));
    expect(onClose).toHaveBeenCalledOnce();

    const dialog = open();
    const veil = dialog.parentElement?.querySelector<HTMLElement>('.veil');
    click(veil!);
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(queryByRole('dialog')).toBeNull();
  });

  it('cannot be closed by the user while not dismissible', () => {
    const onClose = vi.fn();
    render(
      <Modal open onClose={onClose} title="Creating" dismissible={false}>
        <input aria-label="Name" />
      </Modal>,
    );
    const dialog = queryByRole('dialog')!;
    expect(button('Close').disabled).toBe(true);
    click(button('Close'));
    press(focused()!, 'Escape');
    click(dialog.parentElement!.querySelector<HTMLElement>('.veil')!);
    expect(onClose).not.toHaveBeenCalled();
    expect(queryByRole('dialog')).not.toBeNull();
  });
});
