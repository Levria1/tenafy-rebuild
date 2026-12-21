'use client';

import { useEffect, useState, useCallback, useMemo } from 'react';
import Link from 'next/link';
import {
  Table, Button, Select, DatePicker, Tag, Space, Input, Card, Typography, Tooltip, message,
} from 'antd';
import {
  LeftOutlined, RightOutlined, CopyOutlined, CheckOutlined, EditOutlined, CalendarOutlined,
} from '@ant-design/icons';
import { cleaning, user } from '../lib/api';
import useIsMobile from '../hooks/useIsMobile';
import MobileCardList from './mobile/MobileCardList';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
dayjs.extend(isoWeek);

const { Text } = Typography;

function mondayOfWeek(d) {
  const target = dayjs(d);
  const dow = target.day(); // 0=Sun
  const daysSinceMon = dow === 0 ? 6 : (dow - 1);
  return target.subtract(daysSinceMon, 'day').format('YYYY-MM-DD');
}

function effectiveDate(record) {
  return record.checkout_date || record.lease_end || null;
}

function buildGoogleCalendarQuickUrl(record) {
  const dateStr = effectiveDate(record);
  if (!dateStr) return null;
  const day = dayjs(dateStr).format('YYYYMMDD');
  const title = record.tenant_name
    ? `${record.property_name} ${record.unit_name} — Checkout (${record.tenant_name})`
    : `${record.property_name} ${record.unit_name} — Checkout`;
  const details = [
    record.tenant_name ? `Tenant: ${record.tenant_name}` : null,
    record.lease_end ? `Lease End: ${dayjs(record.lease_end).format('MMM D, YYYY')}` : null,
    record.checkout_date ? `Check Out: ${dayjs(record.checkout_date).format('MMM D, YYYY')}` : null,
    record.next_checkin
      ? `Next Check-In: ${dayjs(record.next_checkin).format('MMM D, YYYY')}${record.next_tenant_name ? ` (${record.next_tenant_name})` : ''}`
      : null,
    record.old_code ? `\nOld Code: ${record.old_code}` : null,
    record.new_code ? `New Code: ${record.new_code}` : null,
    record.notes ? `\nNotes: ${record.notes}` : null,
  ].filter(Boolean).join('\n');
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: title,
    dates: `${day}T090000/${day}T093000`,
    ctz: 'Asia/Hong_Kong',
    details,
  });
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

function CodeCell({ value, recordId, field, onSave }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value || '');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setDraft(value || '');
  }, [value]);

  const handleCopy = async () => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      message.success('Code copied');
      setTimeout(() => setCopied(false), 1500);
    } catch {
      message.error('Could not copy');
    }
  };

  const commit = async () => {
    setEditing(false);
    const trimmed = draft.trim();
    if (trimmed === (value || '').trim()) return;
    await onSave(recordId, field, trimmed || null);
  };

  if (editing) {
    return (
      <Input.TextArea
        autoSize={{ minRows: 1, maxRows: 3 }}
        size="small"
        autoFocus
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onBlur={commit}
        onPressEnter={e => {
          if (!e.shiftKey) {
            e.preventDefault();
            commit();
          }
        }}
        onKeyDown={e => {
          if (e.key === 'Escape') {
            setDraft(value || '');
            setEditing(false);
          }
        }}
        placeholder="Enter door code..."
      />
    );
  }

  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 6 }}>
      <span style={{ fontSize: 13, lineHeight: 1.4, wordBreak: 'break-word', color: value ? '#1f1f1f' : '#999' }}>
        {value || '—'}
      </span>
      <span style={{ display: 'inline-flex', gap: 2, flexShrink: 0 }}>
        {value && (
          <Tooltip title="Copy code">
            <Button
              type="text"
              size="small"
              icon={copied ? <CheckOutlined style={{ color: '#52c41a' }} /> : <CopyOutlined />}
              onClick={handleCopy}
              style={{ padding: '0 4px', height: 22 }}
            />
          </Tooltip>
        )}
        <Tooltip title="Edit code">
          <Button
            type="text"
            size="small"
            icon={<EditOutlined />}
            onClick={() => setEditing(true)}
            style={{ padding: '0 4px', height: 22, color: '#8c8c8c' }}
          />
        </Tooltip>
      </span>
    </div>
  );
}

export default function CheckoutScheduleView() {
  const { isMobile } = useIsMobile();
  const [data, setData] = useState([]);
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(false);
  const [propertyFilter, setPropertyFilter] = useState(null);
  const [staffFilter, setStaffFilter] = useState('all'); // 'all' | 'unassigned' | userId
  const [notesLocal, setNotesLocal] = useState({});
  const [savedFlag, setSavedFlag] = useState({}); // { [id]: true }

  const [selectedWeek, setSelectedWeek] = useState(() => mondayOfWeek(dayjs()));

  const todayStr = dayjs().format('YYYY-MM-DD');
  const tomorrowStr = dayjs().add(1, 'day').format('YYYY-MM-DD');

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await cleaning.getCheckoutNotes(selectedWeek);
      if (res.data.code === 200) setData(res.data.data || []);
    } catch (err) {
      console.error('Load checkout notes error:', err);
      message.error('Failed to load checkout schedule');
    } finally {
      setLoading(false);
    }
  }, [selectedWeek]);

  const loadUsers = useCallback(async () => {
    try {
      const res = await user.listUsers({ status: 1 }, { page: 1, limit: 200 });
      if (res.data.code === 200) setUsers(res.data.data.content || []);
    } catch (err) {
      console.error('Load users error:', err);
    }
  }, []);

  useEffect(() => {
    loadData();
    setNotesLocal({});
  }, [loadData]);

  useEffect(() => {
    loadUsers();
  }, [loadUsers]);

  const markSaved = (id) => {
    setSavedFlag(prev => ({ ...prev, [id]: true }));
    setTimeout(() => {
      setSavedFlag(prev => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }, 1800);
  };

  const handleUpdate = async (id, field, value) => {
    try {
      const res = await cleaning.updateCheckoutNotes(id, { [field]: value });
      const gcalSynced = res?.data?.data?.gcal_synced;
      setData(prev => prev.map(r => (
        r.id === id
          ? {
              ...r,
              [field]: value,
              ...(gcalSynced !== undefined ? { gcal_synced: gcalSynced } : {}),
            }
          : r
      )));
      markSaved(id);
    } catch {
      message.error('Failed to save');
    }
  };

  const handleNoteBlur = async (record) => {
    const draft = notesLocal[record.id];
    if (draft === undefined) return;
    if ((draft || '').trim() === (record.notes || '').trim()) {
      setNotesLocal(prev => {
        const next = { ...prev };
        delete next[record.id];
        return next;
      });
      return;
    }
    await handleUpdate(record.id, 'notes', draft.trim() || null);
    setNotesLocal(prev => {
      const next = { ...prev };
      delete next[record.id];
      return next;
    });
  };

  const userOptions = useMemo(() => (
    users.map(u => ({
      label: [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username,
      value: u.id.toString(),
    }))
  ), [users]);

  // Quick staff filter pills: always feature Dennis & CL first if present, plus anyone currently assigned.
  const staffPills = useMemo(() => {
    const byId = new Map();
    for (const u of users) {
      const label = [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username;
      if (/^(dennis|cl)$/i.test(label.trim())) {
        byId.set(u.id.toString(), label.trim());
      }
    }
    for (const row of data) {
      if (row.assigned_user_id) {
        const key = row.assigned_user_id.toString();
        if (!byId.has(key)) {
          byId.set(key, row.assigned_user_name || userOptions.find(o => o.value === key)?.label || 'Assigned');
        }
      }
    }
    return [...byId.entries()].map(([value, label]) => ({ value, label }));
  }, [users, data, userOptions]);

  const sortedData = useMemo(() => (
    [...data].sort((a, b) => {
      const da = effectiveDate(a) || '9999-12-31';
      const db = effectiveDate(b) || '9999-12-31';
      if (da !== db) return da.localeCompare(db);
      const p = String(a.property_name || '').localeCompare(String(b.property_name || ''));
      if (p !== 0) return p;
      return String(a.unit_name || '').localeCompare(String(b.unit_name || ''));
    })
  ), [data]);

  const filteredData = useMemo(() => sortedData.filter(r => {
    if (propertyFilter && r.property_name !== propertyFilter) return false;
    if (staffFilter === 'unassigned') return !r.assigned_user_id;
    if (staffFilter !== 'all') return String(r.assigned_user_id || '') === staffFilter;
    return true;
  }), [sortedData, propertyFilter, staffFilter]);

  const stats = useMemo(() => {
    let today = 0;
    let unassigned = 0;
    let tight = 0;
    for (const r of data) {
      const eff = effectiveDate(r);
      if (eff === todayStr) today++;
      if (!r.assigned_user_id) unassigned++;
      if (eff && r.next_checkin && dayjs(r.next_checkin).diff(dayjs(eff), 'day') <= 1) tight++;
    }
    return { total: data.length, today, unassigned, tight };
  }, [data, todayStr]);

  const propertyOptions = useMemo(
    () => [...new Set(data.map(r => r.property_name))].sort(),
    [data]
  );

  const weekStartObj = dayjs(selectedWeek);
  const weekEndObj = weekStartObj.add(6, 'day');
  const weekLabel = weekStartObj.isValid()
    ? `Wk ${weekStartObj.isoWeek()} · ${weekStartObj.format('MMM D')} – ${weekEndObj.format('MMM D')}`
    : '';

  const renderDateBadges = (record) => {
    const eff = effectiveDate(record);
    const badges = [];
    if (eff === todayStr) badges.push(<Tag color="volcano" key="today" style={{ marginInlineEnd: 4 }}>TODAY</Tag>);
    else if (eff === tomorrowStr) badges.push(<Tag color="blue" key="tmrw" style={{ marginInlineEnd: 4 }}>Tomorrow</Tag>);
    if (eff && record.next_checkin) {
      const gap = dayjs(record.next_checkin).diff(dayjs(eff), 'day');
      if (gap <= 0) badges.push(<Tag color="red" key="turn">Same-day turn</Tag>);
      else if (gap === 1) badges.push(<Tag color="orange" key="turn">Next-day turn</Tag>);
    }
    return badges;
  };

  const columns = [
    {
      title: 'Check Out',
      key: 'checkout_date',
      width: 150,
      sorter: (a, b) => String(effectiveDate(a) || '').localeCompare(String(effectiveDate(b) || '')),
      render: (_, record) => {
        const eff = effectiveDate(record);
        const badges = renderDateBadges(record);
        return (
          <div>
            <div style={{ fontWeight: 600 }}>
              {eff ? dayjs(eff).format('ddd, MMM D') : '—'}
            </div>
            {record.lease_end && record.checkout_date && record.lease_end !== record.checkout_date && (
              <div style={{ fontSize: 11, color: '#8c8c8c' }}>
                Lease end: {dayjs(record.lease_end).format('MMM D')}
              </div>
            )}
            {badges.length > 0 && <div style={{ marginTop: 4 }}>{badges}</div>}
          </div>
        );
      },
    },
    {
      title: 'Property & Unit',
      key: 'unit',
      width: 190,
      filters: propertyOptions.map(p => ({ text: p, value: p })),
      onFilter: (value, record) => record.property_name === value,
      render: (_, record) => (
        <div>
          <div style={{ fontWeight: 600 }}>
            {record.property_name}{' '}
            <Tag color="blue" style={{ marginInlineStart: 4 }}>{record.unit_name}</Tag>
          </div>
          {record.tenant_name && (
            <div style={{ fontSize: 12, marginTop: 2 }}>
              {record.lease_id ? (
                <Link href={`/leasing/${record.lease_id}`} style={{ color: '#1677ff' }}>
                  {record.tenant_name}
                </Link>
              ) : (
                <Text type="secondary">{record.tenant_name}</Text>
              )}
            </div>
          )}
        </div>
      ),
    },
    {
      title: 'Next Check-In',
      dataIndex: 'next_checkin',
      width: 135,
      render: (v, record) => (
        <div>
          <div>{v ? dayjs(v).format('MMM D') : '—'}</div>
          {record.next_tenant_name && (
            <div style={{ fontSize: 11, color: '#8c8c8c' }}>{record.next_tenant_name}</div>
          )}
        </div>
      ),
    },
    {
      title: 'Old Code',
      dataIndex: 'old_code',
      width: 210,
      render: (val, record) => (
        <CodeCell value={val} recordId={record.id} field="old_code" onSave={handleUpdate} />
      ),
    },
    {
      title: 'New Code',
      dataIndex: 'new_code',
      width: 210,
      render: (val, record) => (
        <CodeCell value={val} recordId={record.id} field="new_code" onSave={handleUpdate} />
      ),
    },
    {
      title: 'Assigned To',
      dataIndex: 'assigned_user_id',
      width: 175,
      onCell: () => ({ style: { verticalAlign: 'top' } }),
      render: (val, record) => {
        const gcalUrl = buildGoogleCalendarQuickUrl(record);
        return (
          <div>
            <Select
              size="small"
              style={{ width: '100%' }}
              value={val ? val.toString() : undefined}
              placeholder="Assign staff"
              allowClear
              showSearch
              optionFilterProp="label"
              options={userOptions}
              onChange={v => handleUpdate(record.id, 'assigned_user_id', v || null)}
            />
            <div style={{ marginTop: 4, display: 'flex', alignItems: 'center', gap: 6 }}>
              {record.gcal_synced && (
                <Tag color="green" icon={<CalendarOutlined />} style={{ fontSize: 11, margin: 0 }}>
                  Synced
                </Tag>
              )}
              {gcalUrl && (
                <a
                  href={gcalUrl}
                  target="_blank"
                  rel="noreferrer"
                  style={{ fontSize: 11, color: '#8c8c8c' }}
                >
                  + GCal
                </a>
              )}
            </div>
          </div>
        );
      },
    },
    {
      title: 'Notes (auto-saves)',
      dataIndex: 'notes',
      width: 240,
      onCell: () => ({ style: { verticalAlign: 'top' } }),
      render: (val, record) => (
        <div>
          <Input.TextArea
            autoSize={{ minRows: 1, maxRows: 3 }}
            size="small"
            value={notesLocal[record.id] !== undefined ? notesLocal[record.id] : (val || '')}
            onChange={e => setNotesLocal(prev => ({ ...prev, [record.id]: e.target.value }))}
            onBlur={() => handleNoteBlur(record)}
            onPressEnter={e => {
              if (!e.shiftKey) {
                e.preventDefault();
                e.currentTarget.blur();
              }
            }}
            placeholder="Add notes..."
          />
          {savedFlag[record.id] && (
            <div style={{ fontSize: 11, color: '#52c41a', marginTop: 2 }}>Saved ✓</div>
          )}
        </div>
      ),
    },
  ];

  const renderCheckoutCard = (record) => {
    const eff = effectiveDate(record);
    const isToday = eff === todayStr;
    const gcalUrl = buildGoogleCalendarQuickUrl(record);
    return (
      <Card
        size="small"
        style={{
          borderLeft: isToday ? '4px solid #fa541c' : '3px solid #1677ff',
          background: isToday ? '#fff7e6' : '#fff',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 6 }}>
          <div>
            <Text strong>{record.property_name}</Text>{' '}
            <Tag color="blue">{record.unit_name}</Tag>
            {record.tenant_name && (
              <div style={{ fontSize: 12, marginTop: 2 }}>
                {record.lease_id ? (
                  <Link href={`/leasing/${record.lease_id}`} style={{ color: '#1677ff' }}>
                    {record.tenant_name}
                  </Link>
                ) : record.tenant_name}
              </div>
            )}
          </div>
          <div style={{ textAlign: 'right' }}>
            <Text strong style={{ fontSize: 13 }}>{eff ? dayjs(eff).format('ddd, MMM D') : '—'}</Text>
            <div style={{ marginTop: 2 }}>{renderDateBadges(record)}</div>
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '4px 12px', fontSize: 12, marginBottom: 8 }}>
          <div><Text type="secondary">Lease End:</Text> {record.lease_end ? dayjs(record.lease_end).format('MMM D') : '—'}</div>
          <div>
            <Text type="secondary">Next In:</Text>{' '}
            {record.next_checkin ? dayjs(record.next_checkin).format('MMM D') : '—'}
            {record.next_tenant_name ? ` (${record.next_tenant_name})` : ''}
          </div>
        </div>

        <div style={{ marginBottom: 6 }}>
          <Text type="secondary" style={{ fontSize: 11 }}>Old Code</Text>
          <CodeCell value={record.old_code} recordId={record.id} field="old_code" onSave={handleUpdate} />
        </div>
        <div style={{ marginBottom: 8 }}>
          <Text type="secondary" style={{ fontSize: 11 }}>New Code</Text>
          <CodeCell value={record.new_code} recordId={record.id} field="new_code" onSave={handleUpdate} />
        </div>

        <div style={{ marginBottom: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 2 }}>
            <Text type="secondary" style={{ fontSize: 11 }}>Assigned To</Text>
            <Space size={6}>
              {record.gcal_synced && <Tag color="green" style={{ fontSize: 11, margin: 0 }}>Synced</Tag>}
              {gcalUrl && (
                <a href={gcalUrl} target="_blank" rel="noreferrer" style={{ fontSize: 11 }}>
                  + Add to GCal
                </a>
              )}
            </Space>
          </div>
          <Select
            size="small"
            style={{ width: '100%' }}
            value={record.assigned_user_id ? record.assigned_user_id.toString() : undefined}
            placeholder="Assign staff"
            allowClear
            showSearch
            optionFilterProp="label"
            options={userOptions}
            onChange={v => handleUpdate(record.id, 'assigned_user_id', v || null)}
          />
        </div>

        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <Text type="secondary" style={{ fontSize: 11 }}>Notes (auto-saves)</Text>
            {savedFlag[record.id] && <Text style={{ fontSize: 11, color: '#52c41a' }}>Saved ✓</Text>}
          </div>
          <Input.TextArea
            autoSize={{ minRows: 1, maxRows: 3 }}
            size="small"
            value={notesLocal[record.id] !== undefined ? notesLocal[record.id] : (record.notes || '')}
            onChange={e => setNotesLocal(prev => ({ ...prev, [record.id]: e.target.value }))}
            onBlur={() => handleNoteBlur(record)}
            placeholder="Add notes..."
          />
        </div>
      </Card>
    );
  };

  return (
    <div>
      {/* Week navigation + Summary stats */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 10,
          marginBottom: 12,
        }}
      >
        <Space wrap size={6}>
          <Button
            size="small"
            icon={<LeftOutlined />}
            onClick={() => setSelectedWeek(dayjs(selectedWeek).subtract(7, 'day').format('YYYY-MM-DD'))}
          >
            Prev
          </Button>
          <Button
            size="small"
            onClick={() => setSelectedWeek(mondayOfWeek(dayjs()))}
          >
            This Week
          </Button>
          <Button
            size="small"
            onClick={() => setSelectedWeek(dayjs(selectedWeek).add(7, 'day').format('YYYY-MM-DD'))}
          >
            Next <RightOutlined />
          </Button>
          <DatePicker
            value={dayjs(selectedWeek)}
            onChange={d => d && setSelectedWeek(mondayOfWeek(d))}
            picker="week"
            size="small"
            allowClear={false}
          />
          <Tag color="blue" style={{ margin: 0 }}>{weekLabel}</Tag>
        </Space>

        <Space wrap size={6}>
          <Tag style={{ margin: 0 }}>{stats.total} checkout{stats.total === 1 ? '' : 's'}</Tag>
          {stats.today > 0 && <Tag color="volcano" style={{ margin: 0 }}>{stats.today} today</Tag>}
          {stats.tight > 0 && <Tag color="orange" style={{ margin: 0 }}>{stats.tight} tight turn{stats.tight === 1 ? '' : 's'}</Tag>}
          {stats.unassigned > 0 && <Tag color="default" style={{ margin: 0 }}>{stats.unassigned} unassigned</Tag>}
        </Space>
      </div>

      {/* Staff quick-filter pills + Property filter */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 8,
          marginBottom: 14,
        }}
      >
        <Space wrap size={6}>
          <Button
            size="small"
            type={staffFilter === 'all' ? 'primary' : 'default'}
            onClick={() => setStaffFilter('all')}
          >
            All ({data.length})
          </Button>
          {staffPills.map(pill => {
            const count = data.filter(r => String(r.assigned_user_id || '') === pill.value).length;
            return (
              <Button
                key={pill.value}
                size="small"
                type={staffFilter === pill.value ? 'primary' : 'default'}
                onClick={() => setStaffFilter(pill.value)}
              >
                {pill.label} ({count})
              </Button>
            );
          })}
          <Button
            size="small"
            type={staffFilter === 'unassigned' ? 'primary' : 'default'}
            onClick={() => setStaffFilter('unassigned')}
          >
            Unassigned ({stats.unassigned})
          </Button>
        </Space>

        <Select
          size="small"
          style={{ width: isMobile ? '100%' : 190 }}
          value={propertyFilter}
          onChange={v => setPropertyFilter(v)}
          allowClear
          placeholder="All Properties"
          options={propertyOptions.map(p => ({ label: p, value: p }))}
        />
      </div>

      {isMobile ? (
        <MobileCardList
          dataSource={filteredData}
          renderCard={renderCheckoutCard}
          loading={loading}
          rowKey="id"
          emptyText="No checkouts match this filter"
        />
      ) : (
        <Table
          dataSource={filteredData}
          columns={columns}
          rowKey="id"
          size="small"
          loading={loading}
          pagination={false}
          scroll={{ x: 1260 }}
          rowClassName={record => (effectiveDate(record) === todayStr ? 'checkout-today-row' : '')}
          locale={{ emptyText: 'No checkouts match this filter' }}
        />
      )}
    </div>
  );
}
