'use client';

import { Suspense } from 'react';
import Link from 'next/link';
import { Button, Typography } from 'antd';
import { ClearOutlined } from '@ant-design/icons';
import MainLayout from '../../components/Layout';
import CheckoutScheduleView from '../../components/CheckoutScheduleView';

const { Title } = Typography;

export default function CheckoutSchedulePage() {
  return (
    <Suspense fallback={<div />}>
      <MainLayout>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 8,
            marginBottom: 16,
          }}
        >
          <Title level={4} style={{ margin: 0 }}>Checkout Schedule</Title>
          <Link href="/cleaning">
            <Button size="small" icon={<ClearOutlined />}>All Cleaning Tabs</Button>
          </Link>
        </div>
        <CheckoutScheduleView />
      </MainLayout>
    </Suspense>
  );
}
